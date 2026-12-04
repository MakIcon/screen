const { createHash, randomUUID } = require('node:crypto')
const { createRequire } = require('node:module')
const { Vec3 } = require('vec3')
const { fromNotchianYaw, fromNotchianPitch, toNotchianYaw, toNotchianPitch } = require('mineflayer/lib/conversions')

const LOCAL_VERSION = '26.3'
// Minecraft performs reverse DNS before connecting, even for numeric loopback addresses.
const LOCAL_HOST = '127.0.0.1'
const CAMERA_ENTITY = 0x40000000
const MAX_PENDING_VIEWER_BYTES = 64 * 1024 * 1024
const SPECTATOR_ABILITIES = { flags: 7, flyingSpeed: 0.05, walkingSpeed: 0.1 }
const BOT_MOVEMENT = new Set(['position', 'position_look', 'look', 'flying', 'vehicle_move'])
const AVATAR_EQUIPMENT_SLOTS = [45, 8, 7, 6, 5]
const GAME_MODES = ['survival', 'creative', 'adventure', 'spectator']
const GAME_INPUT = new Set([
  'position', 'position_look', 'look', 'flying', 'player_input', 'tick_end', 'entity_action',
  'vehicle_move', 'steer_boat', 'attack', 'use_entity', 'punch', 'arm_animation', 'block_dig',
  'block_place', 'use_item', 'held_item_slot', 'client_command', 'close_window', 'window_click',
  'craft_recipe_request', 'enchant_item', 'name_item', 'select_trade', 'set_creative_slot',
  'set_beacon_effect', 'update_sign', 'edit_book', 'set_slot_state', 'select_bundle_item'
])
const SNAPSHOT_PACKETS = new Set([
  'update_view_position', 'update_view_distance', 'simulation_distance', 'spawn_position',
  'difficulty', 'initialize_world_border', 'update_time', 'declare_recipes',
  'tags', 'abilities', 'update_health', 'experience'
])
const CONFIGURATION_PACKETS = new Set(['feature_flags', 'registry_data', 'tags'])
const CAMERA_EXCLUDED = new Set([
  'abilities', 'camera', 'open_window', 'open_horse_window', 'close_window', 'window_items',
  'craft_progress_bar', 'set_slot', 'set_cursor_item', 'set_player_inventory', 'held_item_slot',
  'trade_list', 'vehicle_move', 'open_sign_entity', 'death_combat_event', 'face_player', 'update_health'
])
const AVATAR_EFFECTS = new Set(['animation', 'hurt_animation', 'entity_status', 'entity_sound_effect'])
const SESSION_PACKETS = new Set([
  'login', 'respawn', 'position', 'start_configuration', 'keep_alive', 'ping', 'ping_response',
  'kick_disconnect', 'custom_payload', 'server_data', 'hide_message',
  'acknowledge_player_digging'
])
const ENTITY_STATE = new Set(['entity_metadata', 'entity_update_attributes', 'entity_head_rotation'])
const uuidKey = uuid => String(uuid).replace(/-/g, '').toLowerCase()
const chunkKey = (x, z) => `${x},${z}`
const rotationByte = degrees => ((Math.floor(degrees * 256 / 360) + 128) & 255) - 128
const chatText = value => ({ type: 'string', value })

function localControlPorts (serverKey, accountUuid) {
  const digest = createHash('sha256').update(JSON.stringify([serverKey, uuidKey(accountUuid)])).digest()
  const first = digest.readUInt32BE(0) % 20_000
  return Array.from({ length: 8 }, (_, index) => 20_000 + ((first + 7919 * index) % 20_000))
}

function encodeModifiedUtf8 (value) {
  const bytes = Buffer.allocUnsafe(value.length * 3)
  let offset = 0
  // Java NBT encodes NUL and each UTF-16 code unit separately.
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index)
    if (unit > 0 && unit < 0x80) {
      bytes[offset++] = unit
    } else if (unit < 0x800) {
      bytes[offset++] = 0xc0 | (unit >> 6)
      bytes[offset++] = 0x80 | (unit & 0x3f)
    } else {
      bytes[offset++] = 0xe0 | (unit >> 12)
      bytes[offset++] = 0x80 | ((unit >> 6) & 0x3f)
      bytes[offset++] = 0x80 | (unit & 0x3f)
    }
  }
  return bytes.subarray(0, offset)
}

function createViewerCodec (protocolDependency, state) {
  const { ProtoDefCompiler } = protocolDependency('protodef').Compiler
  const data = protocolDependency('minecraft-data')(LOCAL_VERSION)
  const compiler = new ProtoDefCompiler()
  compiler.addTypes(protocolDependency('./datatypes/compiler-minecraft'))
  compiler.addProtocol(data.protocol, [state, 'toClient'])
  protocolDependency('prismarine-nbt').addTypesToCompiler('big', compiler)
  compiler.addTypes({
    Read: {},
    SizeOf: { shortString: ['native', value => 2 + encodeModifiedUtf8(value).length] },
    Write: {
      shortString: ['native', (value, buffer, offset) => {
        const bytes = encodeModifiedUtf8(value)
        buffer.writeUInt16BE(bytes.length, offset)
        bytes.copy(buffer, offset + 2)
        return offset + 2 + bytes.length
      }]
    }
  })
  return compiler.compileProtoDefSync()
}

function createPlayerControl (bot, { accountUuid, serverKey, prepare, onStatus, onError }) {
  const dependency = createRequire(require.resolve('@wp2508/mineflayer'))
  const protocol = dependency('minecraft-protocol')
  const protocolDependency = createRequire(dependency.resolve('minecraft-protocol'))
  const { getNextSequence } = dependency('./lib/interaction_sequence.js')
  const { playerAction } = dependency('./lib/player_action.js')
  const upstream = bot._client
  const originalWrite = upstream.write
  const originalWritePriority = upstream.writePriority
  const forwardPlayerInput = originalWrite.bind(upstream)
  const ports = localControlPorts(serverKey, accountUuid)
  const configuration = []
  const chunks = new Map(), players = new Map(), entities = new Map(), snapshot = new Map()
  const predictions = new Map()
  const avatarUuid = randomUUID()
  let login, commands, server, viewer, authenticated, address, Item, release
  let mode = 'bot', disposed = false, switching = false, worldReady = false, inventoryState = 0
  let teleportId = 0, pendingPosition = null, positionTimeout
  let worldGeneration = 0, avatarPose, avatarEquipment, equipmentQueued = false
  let avatarDig
  let creditsPending = false, viewerAwaitingState = null, pendingViewerBytes = 0
  const pendingViewerPackets = []
  const viewerCodecs = new Map()

  const publish = () => onStatus({ address, mode, switching: switching || Boolean(viewer && (!worldReady || viewerAwaitingState)) })

  function writeRaw (packet, nextState = null, sent) {
    if (!viewer) return
    if (viewerAwaitingState) {
      pendingViewerBytes += packet.length
      if (pendingViewerBytes > MAX_PENDING_VIEWER_BYTES) {
        disconnectViewer('Minecraft не успел загрузить новый мир', false)
        return
      }
      pendingViewerPackets.push({ packet, nextState, sent })
      return
    }
    viewer.writeRaw(packet)
    viewerAwaitingState = nextState
    sent?.()
  }

  function confirmViewerState (state) {
    viewer.state = state
    viewerAwaitingState = null
    while (viewer && !viewerAwaitingState && pendingViewerPackets.length) {
      const { packet, nextState, sent } = pendingViewerPackets.shift()
      pendingViewerBytes -= packet.length
      writeRaw(packet, nextState, sent)
    }
    publish()
  }

  function encodePacket (state, name, params) {
    let codec = viewerCodecs.get(state)
    if (!codec) {
      codec = createViewerCodec(protocolDependency, state)
      viewerCodecs.set(state, codec)
    }
    const packet = { name, params }
    const buffer = Buffer.alloc(codec.sizeOf(packet, 'packet'))
    codec.write(packet, buffer, 0, 'packet')
    return buffer
  }
  const write = (name, params, sent) => {
    if (viewer && login && upstream.state === 'play') writeRaw(encodePacket('play', name, params), null, sent)
  }
  const text = message => write('system_chat', { content: chatText(message), isActionBar: false })
  const transform = (entity = bot.entity) => ({
    x: entity.position.x, y: entity.position.y, z: entity.position.z,
    yaw: toNotchianYaw(entity.yaw || 0), pitch: toNotchianPitch(entity.pitch || 0)
  })

  function positionViewer () {
    if (!viewer || !bot.entity) return
    const id = ++teleportId
    clearPosition()
    pendingPosition = id
    const client = viewer
    write('position', { ...transform(), teleportId: id, flags: 0, dx: 0, dy: 0, dz: 0 }, () => {
      if (pendingPosition !== id) return
      positionTimeout = setTimeout(() => {
        if (client === viewer) disconnectViewer('Minecraft не подтвердил позицию персонажа', true)
      }, 10_000)
    })
  }

  function clearPosition () {
    pendingPosition = null
    clearTimeout(positionTimeout)
  }

  function spawnAvatar () {
    const pose = { ...transform(), onGround: Boolean(bot.entity.onGround) }
    avatarPose = pose
    avatarEquipment = null
    const profile = players.get(bot.player?.uuid)?.player || { name: bot.username, properties: [] }
    write('player_info', {
      action: { add_player: true },
      data: [{ uuid: avatarUuid, player: profile }]
    })
    write('spawn_entity', {
      entityId: CAMERA_ENTITY, objectUUID: avatarUuid, type: bot.registry.entitiesByName.player.id,
      x: pose.x, y: pose.y, z: pose.z, velocity: { x: 0, y: 0, z: 0 },
      pitch: rotationByte(pose.pitch), yaw: rotationByte(pose.yaw), headPitch: rotationByte(pose.yaw), objectData: 0
    })
    syncAvatarEquipment()
  }

  function removeAvatar () {
    stopAvatarDig()
    if (!avatarPose) return
    avatarPose = null
    avatarEquipment = null
    write('entity_destroy', { entityIds: [CAMERA_ENTITY] })
    write('player_remove', { players: [avatarUuid] })
  }

  function updateAvatar (movement, teleport = false) {
    if (!avatarPose || !viewer || !bot.entity) return
    const previous = avatarPose
    const pose = {
      x: movement.x ?? previous.x, y: movement.y ?? previous.y, z: movement.z ?? previous.z,
      yaw: movement.yaw ?? previous.yaw, pitch: movement.pitch ?? previous.pitch,
      onGround: movement.flags?.onGround ?? movement.onGround ?? previous.onGround
    }
    const dX = (Math.round(pose.x * 4096) - Math.round(previous.x * 4096)) / 4096
    const dY = (Math.round(pose.y * 4096) - Math.round(previous.y * 4096)) / 4096
    const dZ = (Math.round(pose.z * 4096) - Math.round(previous.z * 4096)) / 4096
    const yaw = rotationByte(pose.yaw), pitch = rotationByte(pose.pitch)
    const headTurned = yaw !== rotationByte(previous.yaw)
    const turned = headTurned || pitch !== rotationByte(previous.pitch)
    if (teleport || [dX, dY, dZ].some(value => value < -8 || value >= 8)) {
      write('entity_teleport', { entityId: CAMERA_ENTITY, ...pose, dx: 0, dy: 0, dz: 0, flags: 0 })
    } else if (dX || dY || dZ || pose.onGround !== previous.onGround) {
      const delta = { dX, dY, dZ, onGround: pose.onGround }
      if (turned) write('entity_move_look', { entityId: CAMERA_ENTITY, delta, yaw, pitch })
      else write('rel_entity_move', { entityId: CAMERA_ENTITY, delta })
    } else if (turned) {
      write('entity_look', { entityId: CAMERA_ENTITY, yaw, pitch, onGround: pose.onGround })
    }
    if (headTurned) write('entity_head_rotation', { entityId: CAMERA_ENTITY, headYaw: yaw })
    avatarPose = pose
  }

  function syncAvatarEquipment () {
    if (!avatarPose || !viewer || !Item || upstream.state !== 'play') return
    const items = [bot.heldItem, ...AVATAR_EQUIPMENT_SLOTS.map(slot => bot.inventory.slots[slot])]
    const equipments = items.map((item, slot) => ({ slot, item: Item.toNotch(item) }))
    const packet = encodePacket('play', 'entity_equipment', { entityId: CAMERA_ENTITY, equipments })
    if (avatarEquipment?.equals(packet)) return
    avatarEquipment = packet
    writeRaw(packet)
  }

  function scheduleAvatarEquipment () {
    if (!avatarPose || equipmentQueued) return
    equipmentQueued = true
    queueMicrotask(() => {
      equipmentQueued = false
      try { syncAvatarEquipment() } catch (error) { onError(error) }
    })
  }

  function stopAvatarDig () {
    if (!avatarDig) return
    const { location, timer } = avatarDig
    avatarDig = null
    clearInterval(timer)
    write('block_break_animation', { entityId: CAMERA_ENTITY, location, destroyStage: -1 })
  }

  function updateAvatarDig (data) {
    const { status, location } = data
    if (status === 0) {
      stopAvatarDig()
      const position = new Vec3(location.x, location.y, location.z)
      const block = bot.blockAt(position)
      const duration = block && bot.digTime(block)
      if (!(duration >= 50) || !Number.isFinite(duration)) return
      const started = performance.now()
      let stage = -1
      const tick = () => {
        const next = Math.min(9, Math.floor((performance.now() - started) * 10 / duration))
        if (next === stage) return
        stage = next
        write('block_break_animation', { entityId: CAMERA_ENTITY, location: position, destroyStage: stage })
      }
      avatarDig = { location: position, stateId: block.stateId, timer: setInterval(tick, 50) }
      tick()
    } else if ((status === playerAction(bot, 1) || status === playerAction(bot, 2)) &&
      avatarDig?.location.equals(location)) {
      stopAvatarDig()
    }
  }

  function onBlockUpdate (_previous, block) {
    if (avatarDig && block?.position.equals(avatarDig.location) && block.stateId !== avatarDig.stateId) stopAvatarDig()
  }

  function writeBotPacket (name, data, send = originalWrite) {
    if (release && this.state === 'play' && GAME_INPUT.has(name)) return
    const result = send.call(this, name, data)
    if (avatarPose && this.state === 'play') {
      try {
        if (BOT_MOVEMENT.has(name)) updateAvatar(data)
        if (name === 'punch') write('animation', { entityId: CAMERA_ENTITY, animation: 0 })
        if (name === 'block_dig') updateAvatarDig(data)
      } catch (error) { onError(error) }
    }
    return result
  }

  function writePriorityBotPacket (name, data) {
    return writeBotPacket.call(this, name, data, originalWritePriority)
  }

  function sendInventory () {
    write('window_items', {
      windowId: 0, stateId: inventoryState, items: bot.inventory.slots.map(item => Item.toNotch(item)),
      carriedItem: Item.toNotch(bot.inventory.selectedItem)
    })
    write('held_item_slot', { slot: bot.quickBarSlot || 0 })
  }

  function blockWorld (name, data, packet) {
    if (name === 'map_chunk') chunks.set(chunkKey(data.x, data.z), { data })
    if (name === 'unload_chunk') chunks.delete(chunkKey(data.chunkX ?? data.x, data.chunkZ ?? data.z))
    if (name === 'update_light') {
      const column = chunks.get(chunkKey(data.chunkX ?? data.x, data.chunkZ ?? data.z))
      if (column) column.light = Buffer.from(packet)
    }
    if (name === 'tile_entity_data') {
      const { x, y, z } = data.location
      const column = chunks.get(chunkKey(Math.floor(x / 16), Math.floor(z / 16)))
      if (column) (column.blockEntities ??= new Map()).set(`${x},${y},${z}`, Buffer.from(packet))
    }
  }

  function clearWorld () {
    chunks.clear()
    entities.clear()
    for (const key of ['update_view_position', 'spawn_position', 'initialize_world_border']) snapshot.delete(key)
  }

  function clearSession () {
    avatarPose = null
    avatarEquipment = null
    commands = null
    clearWorld()
    snapshot.clear()
    players.clear()
    inventoryState = 0
  }

  function beginWorldChange () {
    stopAvatarDig()
    worldGeneration++
    worldReady = false
    creditsPending = false
    clearPosition()
    predictions.clear()
  }

  function sendLogin () {
    const worldState = mode === 'camera' ? { ...login.worldState, gamemode: 'spectator' } : login.worldState
    write('login', { ...login, onlineMode: true, enforcesSecureChat: false, worldState })
    if (mode === 'camera') write('abilities', SPECTATOR_ABILITIES)
  }

  function relayEquipment (data, body, fullPacket) {
    if (body.length !== fullPacket.length) return
    const entity = entities.get(data.entityId)
    const { proto } = upstream.deserializer
    const packetIdSize = proto.read(fullPacket, 0, 'varint').size
    let offset = packetIdSize + proto.read(fullPacket, packetIdSize, 'varint').size
    const slotOffsets = []
    for (const { slot } of data.equipments) {
      const nextOffset = offset + 1 + proto.read(fullPacket, offset + 1, 'Slot').size
      slotOffsets.push({ slot, offset, nextOffset })
      offset = nextOffset
    }
    if (offset !== fullPacket.length) return

    // The protocol reader clears the continuation bits in its input buffer.
    // Restore them without serializing the items or their components again.
    const packet = Buffer.from(fullPacket)
    for (const { offset, nextOffset } of slotOffsets) {
      if (nextOffset < packet.length) packet[offset] |= 0x80
    }
    if (entity) {
      const header = Buffer.from(packet.subarray(0, slotOffsets[0].offset))
      const equipment = entity.equipment ??= { header, slots: new Map() }
      for (const { slot, offset, nextOffset } of slotOffsets) {
        equipment.slots.set(slot, Buffer.from(packet.subarray(offset, nextOffset)))
      }
    }
    writeRaw(packet)
  }

  function restoreEquipment ({ header, slots }) {
    const packet = Buffer.concat([header, ...slots.values()])
    let offset = header.length
    for (const entry of slots.values()) {
      packet[offset] = (packet[offset] & 0x7f) | (offset + entry.length < packet.length ? 0x80 : 0)
      offset += entry.length
    }
    writeRaw(packet)
  }

  function readUpstream (data, { name, state }, body, fullPacket) {
    if (state === 'configuration') {
      if (CONFIGURATION_PACKETS.has(name)) {
        const packet = Buffer.from(fullPacket)
        configuration.push(packet)
        writeRaw(packet)
      } else if (name === 'finish_configuration') {
        writeRaw(fullPacket, 'play')
      }
      return
    }
    if (state !== 'play') return
    if (name === 'start_configuration') {
      beginWorldChange()
      clearSession()
      login = null
      configuration.length = 0
      writeRaw(fullPacket, 'configuration')
      if (viewer) publish()
      return
    }
    if (name === 'login') {
      beginWorldChange()
      clearSession()
      login = data
      if (viewer) sendLogin()
      return
    }
    if (name === 'respawn' && login) {
      const previous = login.worldState
      const { worldState } = data
      beginWorldChange()
      if (previous.dimension !== worldState.dimension || previous.name !== worldState.name) clearWorld()
      login = { ...login, worldState }
      if (viewer) {
        removeAvatar()
        if (mode === 'camera') {
          write(name, { ...data, worldState: { ...worldState, gamemode: 'spectator' } })
          write('abilities', SPECTATOR_ABILITIES)
        } else {
          writeRaw(fullPacket)
        }
        publish()
      }
      return
    }
    if (!login) return
    if (name === 'game_state_change' && data.reason === 'win_game') {
      if (mode !== 'player') {
        // Mineflayer handles the legacy value 1. Java 26.3 sends 0.
        if (data.gameMode !== 1) forwardPlayerInput('client_command', { actionId: 0 })
        return
      }
      creditsPending = true
    }
    if (name === 'declare_commands') {
      commands = Buffer.from(fullPacket)
      writeRaw(commands)
      return
    }
    if (name === 'entity_equipment') {
      relayEquipment(data, body, fullPacket)
      return
    }
    if (name === 'player_chat') {
      if (!viewer || (data.filterType !== 0 && data.filterType !== 2)) return
      const { plainMessage, filterTypeMask, unsignedChatContent, type, networkName, networkTargetName } = data
      const message = data.filterType === 2
        ? chatText(plainMessage.split('').map((unit, index) => {
          const word = filterTypeMask?.[index >> 6] ?? 0n
          return (word & (1n << BigInt(index & 63))) === 0n ? unit : '#'
        }).join(''))
        : unsignedChatContent ?? chatText(plainMessage)
      // Signed chat indices and acknowledgements belong to the upstream session.
      write('profileless_chat', { message, type, name: networkName, target: networkTargetName })
      return
    }
    if (mode === 'camera') {
      const botId = login.entityId
      if (name === 'collect' && data.collectorEntityId === botId) {
        if (avatarPose) write(name, { ...data, collectorEntityId: CAMERA_ENTITY })
        return
      }
      if (name === 'block_break_animation' && data.entityId === botId) {
        if (avatarPose) {
          if (avatarDig?.location.equals(data.location)) clearInterval(avatarDig.timer)
          write(name, { ...data, entityId: CAMERA_ENTITY })
        }
        return
      }
      const localPermissions = name === 'entity_status' && data.entityStatus >= 24 && data.entityStatus <= 28
      if (AVATAR_EFFECTS.has(name) && data.entityId === botId && !localPermissions) {
        if (avatarPose) write(name, { ...data, entityId: CAMERA_ENTITY })
        return
      }
      if (name === 'damage_event' &&
        (data.entityId === botId || data.sourceCauseId === botId + 1 || data.sourceDirectId === botId + 1)) {
        if (avatarPose || data.entityId !== botId) {
          const avatarSource = sourceId => sourceId === botId + 1 ? (avatarPose ? CAMERA_ENTITY + 1 : 0) : sourceId
          write(name, {
            ...data,
            entityId: data.entityId === botId ? CAMERA_ENTITY : data.entityId,
            sourceCauseId: avatarSource(data.sourceCauseId),
            sourceDirectId: avatarSource(data.sourceDirectId)
          })
        }
        return
      }
    }
    blockWorld(name, data, fullPacket)
    if (name === 'acknowledge_player_digging') {
      const sequenceId = predictions.get(data.sequenceId)
      for (const id of predictions.keys()) if (id <= data.sequenceId) predictions.delete(id)
      if (mode === 'player' && sequenceId !== undefined) write(name, { sequenceId })
    }
    if (SNAPSHOT_PACKETS.has(name)) snapshot.set(name, Buffer.from(fullPacket))
    if ((name === 'window_items' || name === 'set_slot') && data.windowId === 0) inventoryState = data.stateId
    if (name === 'player_info') {
      for (const entry of data.data) {
        const player = players.get(entry.uuid) || { uuid: entry.uuid }
        if (entry.player !== undefined) player.player = entry.player
        if (entry.listed !== undefined) player.listed = entry.listed
        players.set(entry.uuid, player)
      }
    } else if (name === 'player_remove') {
      for (const uuid of data.players) players.delete(uuid)
    } else if (name === 'spawn_entity') {
      entities.set(data.entityId, { spawn: data, packets: new Map() })
    } else if (name === 'entity_destroy') {
      for (const id of data.entityIds) entities.delete(id)
    } else if (ENTITY_STATE.has(name)) {
      const entity = entities.get(data.entityId)
      const previous = entity?.packets.get(name)
      if (previous && name === 'entity_metadata') {
        const entries = new Map(previous.metadata.map(entry => [entry.key, entry]))
        for (const entry of data.metadata) entries.set(entry.key, entry)
        data = { ...data, metadata: [...entries.values()] }
      }
      entity?.packets.set(name, data)
    }
    if (viewer && !SESSION_PACKETS.has(name) && !(mode === 'camera' && (CAMERA_EXCLUDED.has(name) || name === 'game_state_change' && data.reason === 'change_game_mode'))) {
      // Both clients use the same protocol. Preserve server formatting and NBT bytes.
      writeRaw(fullPacket)
    }
  }

  function renderWorld () {
    sendLogin()
    for (const [name, packet] of snapshot) if (!CAMERA_EXCLUDED.has(name)) writeRaw(packet)
    if (commands) writeRaw(commands)
    if (!snapshot.has('update_view_position')) {
      const { x, z } = bot.entity.position
      write('update_view_position', { chunkX: Math.floor(x / 16), chunkZ: Math.floor(z / 16) })
    }
    positionViewer()
    write('game_state_change', { reason: 'level_chunks_load_start', gameMode: 0 })
    write('chunk_batch_start', {})
    for (const { data, light, blockEntities } of chunks.values()) {
      const column = bot.world?.getColumn(data.x, data.z)
      write('map_chunk', column ? { ...data, chunkData: column.dump() } : data)
      if (light) writeRaw(light)
      for (const block of blockEntities?.values() || []) writeRaw(block)
    }
    write('chunk_batch_finished', { batchSize: chunks.size })
    for (const player of players.values()) {
      if (!player.player) continue
      write('player_info', {
        action: { add_player: true, update_listed: true },
        data: [{ ...player, listed: Number(Boolean(player.listed)) }]
      })
    }
    for (const [id, { spawn, packets, equipment }] of entities) {
      const entity = bot.entities[id]
      if (!entity || id === bot.entity.id) continue
      const pose = transform(entity)
      write('spawn_entity', { ...spawn, x: pose.x, y: pose.y, z: pose.z, yaw: rotationByte(pose.yaw), pitch: rotationByte(pose.pitch) })
      for (const [name, data] of packets) write(name, data)
      if (equipment) restoreEquipment(equipment)
    }
    spawnAvatar()
  }

  function releasePlayer (closeWindow = true) {
    const resume = release
    if (!resume) return
    release = null
    predictions.clear()
    try {
      bot.setExternalMovementControl(false)
      if (closeWindow && bot.currentWindow && !upstream.ended && upstream.state === 'play') bot.closeWindow(bot.currentWindow)
      if (creditsPending && !upstream.ended && upstream.state === 'play') {
        creditsPending = false
        forwardPlayerInput('client_command', { actionId: 0 })
      }
    } finally {
      resume()
    }
  }

  function detachViewer (client, closeWindow) {
    if (authenticated !== client) return
    authenticated = null
    viewer = null
    stopAvatarDig()
    avatarPose = null
    avatarEquipment = null
    viewerAwaitingState = null
    pendingViewerPackets.length = 0
    pendingViewerBytes = 0
    client.off('packet', readPlayer)
    clearPosition()
    mode = 'bot'
    releasePlayer(closeWindow)
    if (!disposed) publish()
  }

  function disconnectViewer (reason, closeWindow) {
    const client = authenticated
    if (!client) return
    try {
      detachViewer(client, closeWindow)
    } finally {
      client.end(reason)
    }
  }

  async function switchMode (action) {
    if (!['take', 'bot', 'camera'].includes(action)) throw new Error('Неизвестный режим управления')
    if (!viewer) throw new Error('Сначала подключитесь к локальному адресу из Minecraft')
    if (!login || !worldReady || viewerAwaitingState || upstream.state !== 'play') throw new Error('Дождитесь загрузки мира')
    if (switching) throw new Error('Смена управления уже выполняется')
    if (action === 'take' && mode === 'player') return
    if (action === 'take') {
      const client = viewer
      const generation = worldGeneration
      switching = true
      publish()
      try {
        const resume = await prepare()
        if (client !== viewer || disposed) { resume(); return }
        if (generation !== worldGeneration || !worldReady || viewerAwaitingState || upstream.state !== 'play') {
          resume()
          throw new Error('Мир сменился во время передачи управления')
        }
        if (bot.currentWindow) {
          try { bot.closeWindow(bot.currentWindow) } catch (error) { resume(); throw error }
        }
        release = resume
        bot.setExternalMovementControl(true)
        mode = 'player'
        removeAvatar()
        write('game_state_change', { reason: 'change_game_mode', gameMode: Math.max(0, GAME_MODES.indexOf(bot.game?.gameMode)) })
        const abilities = snapshot.get('abilities')
        if (abilities) writeRaw(abilities)
        else write('abilities', { flags: 0, flyingSpeed: 0.05, walkingSpeed: 0.1 })
        positionViewer()
        sendInventory()
        const health = snapshot.get('update_health')
        if (health) writeRaw(health)
        text('Вы управляете персонажем бота. .bot — вернуть управление')
      } catch (error) {
        if (release && client === viewer) disconnectViewer('Не удалось передать управление персонажем', true)
        throw error
      } finally {
        switching = false
        publish()
      }
    } else {
      if (mode === 'player') {
        const windowId = bot.currentWindow?.id
        clearPosition()
        mode = 'camera'
        releasePlayer()
        if (windowId !== undefined) write('close_window', { windowId })
        write('game_state_change', { reason: 'change_game_mode', gameMode: 3 })
        write('abilities', SPECTATOR_ABILITIES)
        spawnAvatar()
      }
      if (action === 'camera') positionViewer()
      text(action === 'camera' ? 'Камера перенесена к персонажу. Управляет бот.' : 'Бот снова управляет персонажем.')
      publish()
    }
  }

  function readPlayer (data, { name, state }, _packet, fullPacket) {
    if (viewerAwaitingState) {
      if (viewerAwaitingState === 'configuration' && state === 'play' && name === 'configuration_acknowledged') {
        confirmViewerState('configuration')
      } else if (viewerAwaitingState === 'play' && state === 'configuration' && name === 'finish_configuration') {
        confirmViewerState('play')
      }
      return
    }
    if (state !== 'play') return
    if (name === 'teleport_confirm') {
      if (data.teleportId === pendingPosition) clearPosition()
      return
    }
    if (name === 'chat_message' && ['.take', '.bot', '.camera'].includes(data.message)) {
      const client = viewer
      void switchMode(data.message.slice(1)).catch(error => { if (client === viewer) text(error.message) })
      return
    }
    if (mode !== 'player' || !release || !worldReady || upstream.state !== 'play') return
    if (name === 'chat_message') { bot.chat(data.message); return }
    if (name === 'chat_command' || name === 'chat_command_signed') { bot.chat(`/${data.command}`); return }
    if (!GAME_INPUT.has(name) || (pendingPosition !== null && name !== 'tick_end' && name !== 'client_command')) return
    if (name === 'client_command' && data.actionId === 0) creditsPending = false
    if (name === 'held_item_slot' && data.slotId >= 0 && data.slotId < 9) bot.setQuickBarSlot(data.slotId)
    if (name === 'close_window' && bot.currentWindow?.id === data.windowId) bot.closeWindow(bot.currentWindow)
    if (['position', 'position_look', 'look', 'flying'].includes(name)) {
      const { entity } = bot
      if (Number.isFinite(data.x) && Number.isFinite(data.y) && Number.isFinite(data.z)) entity.position.set(data.x, data.y, data.z)
      if (Number.isFinite(data.yaw)) entity.yaw = fromNotchianYaw(data.yaw)
      if (Number.isFinite(data.pitch)) entity.pitch = fromNotchianPitch(data.pitch)
      entity.onGround = Boolean(data.flags?.onGround ?? data.onGround)
      entity.isCollidedHorizontally = Boolean(data.flags?.hasHorizontalCollision)
    }
    if (Number.isInteger(data.sequence)) {
      const sequence = getNextSequence(bot)
      predictions.set(sequence, data.sequence)
      if (predictions.size > 256) predictions.delete(predictions.keys().next().value)
      forwardPlayerInput(name, { ...data, sequence })
    } else {
      upstream.writeRaw(fullPacket)
    }
  }

  function keepViewerAlive (client) {
    let lastReply = Date.now()
    const markActive = () => { lastReply = Date.now() }
    client.on('keep_alive', markActive)
    client.on('state', markActive)
    const timer = setInterval(() => {
      if (Date.now() - lastReply > 30_000) {
        client.end('Minecraft не ответил на проверку соединения')
      } else if (client === viewer && !viewerAwaitingState) {
        client.write('keep_alive', { keepAliveId: BigInt(Date.now()) })
      }
    }, 4_000)
    client.once('end', () => clearInterval(timer))
  }

  function start () {
    Item = dependency('prismarine-item')(bot.registry)
    bot.on('heldItemChanged', scheduleAvatarEquipment)
    bot.inventory.on('updateSlot', scheduleAvatarEquipment)
    listen(0)
  }

  function listen (attempt) {
    server = protocol.createServer({
      version: LOCAL_VERSION, host: LOCAL_HOST, port: ports[attempt], maxPlayers: 1, 'online-mode': true,
      registryCodec: {}, hideErrors: true, keepAlive: false, motd: 'ScreenLauncher · Bot control',
      beforeLogin (client) {
        const send = client.write.bind(client)
        const end = client.end.bind(client)
        client.end = (reason, component) => {
          const message = reason instanceof Error ? reason.message : String(reason || 'Локальное подключение закрыто')
          const nbtReason = component?.type ? component : chatText(message)
          if (client.state === 'configuration') {
            try { client.writeRaw(encodePacket('configuration', 'disconnect', { reason: nbtReason })) } finally { end(message) }
          } else {
            end(message, client.state === 'play' ? nbtReason : component)
          }
        }
        client.write = (name, data) => {
          if (name === 'kick_disconnect' && client.state === 'play') return client.writeRaw(encodePacket('play', name, data))
          if (name === 'success') data = { ...data, sessionId: randomUUID() }
          // Java resolves references to tags when configuration finishes.
          if (name === 'finish_configuration' && client.state === 'configuration') {
            for (const packet of configuration) client.writeRaw(packet)
          }
          return send(name, data)
        }
      }
    })
    server.on('error', error => {
      if (disposed) return
      if (['EADDRINUSE', 'EACCES'].includes(error.code) && attempt + 1 < ports.length) listen(attempt + 1)
      else onError(error)
    })
    server.on('listening', () => {
      if (disposed) { server.close(); return }
      const socket = server.socketServer.address()
      address = `${socket.address}:${socket.port}`
      publish()
    })
    server.on('login', client => {
      if (disposed || !login || !worldReady || authenticated || uuidKey(client.uuid) !== uuidKey(accountUuid)) {
        client.end('Управление доступно владельцу активной сессии бота.')
        return
      }
      authenticated = client
      client.on('error', onError)
      client.once('end', () => detachViewer(client))
    })
    server.on('playerJoin', client => {
      if (authenticated !== client || !login || !worldReady || !bot.entity) {
        client.end('Мир бота ещё загружается')
        return
      }
      viewer = client
      mode = 'camera'
      client.on('packet', readPlayer)
      keepViewerAlive(client)
      try {
        renderWorld()
        text('.take — играть   .bot — вернуть боту   .camera — камера у бота')
        publish()
      } catch (error) { onError(error); disconnectViewer('Не удалось открыть состояние мира бота', false) }
    })
  }

  const onForcedMove = () => {
    const loading = !worldReady
    worldReady = true
    if (!viewer) return
    if (mode === 'player' || loading) positionViewer()
    if (mode === 'camera' && loading) spawnAvatar()
    if (mode === 'camera' && !loading) updateAvatar({ ...transform(), onGround: Boolean(bot.entity.onGround) }, true)
    if (loading) publish()
  }
  upstream.on('packet', readUpstream)
  upstream.write = writeBotPacket
  if (originalWritePriority) upstream.writePriority = writePriorityBotPacket
  bot.on('forcedMove', onForcedMove)
  bot.on('blockUpdate', onBlockUpdate)
  return {
    start,
    switchMode,
    get busy () { return switching || mode === 'player' },
    close () {
      if (disposed) return
      disposed = true
      clearPosition()
      upstream.off('packet', readUpstream)
      if (upstream.write === writeBotPacket) upstream.write = originalWrite
      if (upstream.writePriority === writePriorityBotPacket) upstream.writePriority = originalWritePriority
      bot.off('heldItemChanged', scheduleAvatarEquipment)
      bot.inventory?.off('updateSlot', scheduleAvatarEquipment)
      bot.off('forcedMove', onForcedMove)
      bot.off('blockUpdate', onBlockUpdate)
      disconnectViewer('Локальное подключение закрыто', false)
      if (server?.socketServer.listening) server.close()
      address = null
      mode = 'bot'
      publish()
    }
  }
}

module.exports = { createPlayerControl, localControlPorts }
