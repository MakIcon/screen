import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import worker from './worker.cjs';
import fabricSupport from './fabric.cjs';

const require = createRequire(import.meta.url);
const { startServer, openMenu } = require('./vendor/mineflayer-fabric/test/server.js');
const { moddedRegistries } = require('./vendor/mineflayer-fabric/test/fixtures.js');
const { CHANNELS } = require('./mineflayer-fabric.cjs');
const fixtureFeatures = { features: ['minecraft:vanilla'] };
const fixtureTags = { tags: [{ tagType: 'minecraft:block', tags: [{ tagName: 'minecraft:infiniburn_overworld', entries: [1] }] }] };

function launchWorker(t, port, connection = {}, version, settings = {}, nodeArgs = []) {
  const child = spawn(process.execPath, ['--no-deprecation', ...nodeArgs, process.env.SCREEN_MINEFLAYER_WORKER || fileURLToPath(new URL('./worker.cjs', import.meta.url))], {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const events = [], output = new EventEmitter();
  let pending = '', stderr = '', closed = false;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', data => { stderr += data; });
  child.stdout.on('data', data => {
    pending += data;
    let end;
    while ((end = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      if (!line.trim()) continue;
      try { events.push(JSON.parse(line)); } catch { stderr += line; }
      output.emit('update');
    }
  });
  child.on('error', error => { stderr += error.message; closed = true; output.emit('update'); });
  child.on('close', () => { closed = true; output.emit('update'); });
  t.after(async () => {
    if (!closed) { const stopped = once(child, 'close'); child.kill(); await stopped; }
  });
  child.stdin.write(JSON.stringify({
    server: { host: '127.0.0.1', port, version }, ownerName: 'Owner',
    account: { mode: 'offline', username: 'FabricBot' },
    connection: { autoReconnect: false, ...connection }, combat: { enabled: false },
    survival: { autoEat: false, emergencyMlg: false },
    ...settings,
  }) + '\n');
  async function waitFor(predicate) {
    while (!predicate(events)) {
      assert.equal(closed, false, `worker exited: ${JSON.stringify(events)} ${stderr}`);
      await once(output, 'update', { signal: t.signal });
    }
  }
  return { child, events, waitFor, get stderr() { return stderr; } };
}

for (const [version, era] of [
  ['1.16.5', 'play-nbt'], ['1.20.1', 'play-direct-only'],
  ['1.21.4', 'config-direct-attributes'], ['26.1', 'config-sync'],
]) {
  test(`launcher worker spawns with mod registries on Fabric ${version}`, { timeout: 20000 }, async t => {
    const { port, seen } = await startServer(t, { version, era, registries: moddedRegistries(version), splitSize: 4096 });
    const running = launchWorker(t, port);
    await running.waitFor(events => events.some(e => e.type === 'ready') && events.some(e => e.message?.includes('Fabric registry sync complete')));
    assert.deepEqual(running.events.filter(e => e.type === 'error'), []);
    assert.ok(running.events.some(e => e.message?.includes('Fabric mod data adapted')));
    assert.deepEqual(seen.errors, []);
    assert.equal(seen.acks, era.startsWith('play') ? 0 : 1);
    assert.doesNotMatch(running.stderr, /(?:TypeError|ReferenceError|RangeError|Error:)/);
  });
}

for (const version of ['1.8.8', '1.20.4', '26.1']) {
  test(`launcher worker keeps ordinary ${version} servers free of Fabric announcements`, { timeout: 20000 }, async t => {
    const { port, seen } = await startServer(t, { version });
    const running = launchWorker(t, port);
    await running.waitFor(events => events.some(e => e.type === 'ready'));
    assert.deepEqual(running.events.filter(e => e.type === 'error'), []);
    assert.equal(seen.payloads.some(p => p.channel.startsWith('fabric:') || p.channel === CHANNELS.register), false);
    assert.equal(running.events.some(e => e.message?.startsWith('Fabric ')), false);
    assert.deepEqual(seen.errors, []);
  });
}

async function startJava263(t, onJoin) {
    const require263 = createRequire(require.resolve('@wp2508/mineflayer'));
    const protocol = require263('minecraft-protocol');
    const data = require263('minecraft-data')('26.3');
    const Chunk = require263('prismarine-chunk')('26.3');
    const Item = require263('prismarine-item')(require263('prismarine-registry')('26.3'));
    const chunk = new Chunk({ minY: -64, worldHeight: 384 });
    const { Vec3 } = require('vec3');
    chunk.setBlockStateId(new Vec3(0, 63, 0), data.blocksByName.stone.minStateId);
    const server = protocol.createServer({
      'online-mode': false, version: '26.3', port: 0, host: '127.0.0.1', keepAlive: false,
      beforeLogin(client) {
        const write = client.write.bind(client);
        client.write = (name, packet) => {
          if (name === 'finish_configuration') {
            write('feature_flags', fixtureFeatures);
            write('tags', fixtureTags);
          }
          return write(name, name === 'success' ? { ...packet, sessionId: client.uuid } : packet);
        };
      },
    });
    t.after(() => server.close());
    await once(server, 'listening');
    const errors = [];
    server.on('connection', client => client.on('error', error => errors.push(error)));
    server.on('playerJoin', client => {
      client.write('login', { ...data.loginPacket, entityId: client.id, onlineMode: false });
      onJoin(client, { Item, data, chunk, Vec3 });
      client.write('update_health', { health: 20, food: 20, foodSaturation: 5 });
      client.write('position', { x: 0.5, y: 64, z: 0.5, yaw: 0, pitch: 0, flags: 0, teleportId: 1, dx: 0, dy: 0, dz: 0 });
      const items = Array.from({ length: 46 }, () => Item.toNotch(null));
      items[36] = Item.toNotch(new Item(data.itemsByName.stone.id, 4));
      client.write('window_items', { windowId: 0, stateId: 3, items, carriedItem: Item.toNotch(null) });
      client.write('map_chunk', {
        x: 0, z: 0, heightmaps: [], chunkData: chunk.dump(), blockEntities: [],
        skyLightMask: Buffer.alloc(0), blockLightMask: Buffer.alloc(0),
        emptySkyLightMask: Buffer.alloc(0), emptyBlockLightMask: Buffer.alloc(0), skyLight: [], blockLight: [],
      });
    });
    return { server, protocol, require263, errors, port: server.socketServer.address().port };
}

for (const configuredVersion of ['26.3', undefined]) {
  test(`launcher worker spawns and acknowledges world ticks on 26.3 (${configuredVersion ? 'explicit' : 'automatic'})`, { timeout: 20000 }, async t => {
    const updates = new EventEmitter();
    let gameClient, loaded = false, ticks = 0, jumped = false;
    const { port, errors } = await startJava263(t, client => {
      gameClient = client;
      client.on('player_loaded', () => { loaded = true; updates.emit('change'); });
      client.on('tick_end', () => { ticks++; updates.emit('change'); });
      client.on('player_input', ({ inputs }) => {
        if (inputs.jump) { jumped = true; updates.emit('change'); }
      });
    });
    const running = launchWorker(t, port, {}, configuredVersion);
    await running.waitFor(events => events.some(e => e.type === 'ready') && events.some(e => e.type === 'inventory'));
    while (!loaded || ticks < 3) await once(updates, 'change', { signal: t.signal });
    running.child.stdin.write(JSON.stringify({ type: 'command', requestId: 'jump-26.3', message: 'jump' }) + '\n');
    while (!jumped) await once(updates, 'change', { signal: t.signal });
    assert.equal(gameClient.protocolVersion, 777);
    assert.equal(gameClient.username, 'FabricBot');
    assert.ok(running.events.some(e => e.type === 'minecraft_catalog' && e.catalog.version === '26.3'));
    assert.deepEqual(running.events.filter(e => e.type === 'error'), []);
    assert.deepEqual(errors, []);
  });
}

for (const configuredVersion of ['26.3', undefined]) {
  test(`the Java 26.3 worker joins an SRV domain without a port (${configuredVersion ? 'explicit game version' : 'version detection'})`, { timeout: 15000 }, async t => {
    const host = 'play.screen.test';
    const { server, port, errors } = await startJava263(t, () => {});
    const handshakes = [];
    server.on('connection', client => {
      client.on('set_protocol', packet => handshakes.push(packet));
    });
    const preload = `data:text/javascript,${encodeURIComponent(`
      import dns from 'node:dns/promises';
      let queries = 0;
      dns.resolveSrv = async name => {
        if (name !== '_minecraft._tcp.${host}' || ++queries !== 1) process.exit(71);
        return [
          { name: '127.0.0.1', port: 1, priority: 20 },
          { name: '127.0.0.1', port: ${port}, priority: 0 },
        ];
      };
    `)}`;
    const running = launchWorker(t, port, {}, configuredVersion,
      { server: { host, port: 0, version: configuredVersion } }, ['--import', preload]);
    await running.waitFor(events => events.some(e => e.type === 'ready'));
    assert.deepEqual(handshakes.map(packet => [packet.serverHost, packet.serverPort, packet.nextState]),
      (configuredVersion ? [2] : [1, 2]).map(state => [host, 25565, state]));
    assert.deepEqual(running.events.filter(e => e.type === 'error'), []);
    assert.deepEqual(errors, []);
  });
}

test('the Java 26.3 worker equips a mixed set and drops every slot with modern item hashes', { timeout: 20000 }, async t => {
  let game, makeItem;
  const clicks = [];
  const { port, errors } = await startJava263(t, (client, { Item, data }) => {
    game = client;
    makeItem = (name, damage) => {
      const item = new Item(data.itemsByName[name].id, 1);
      if (damage) item.components.push({ type: 'damage', data: damage });
      return Item.toNotch(item);
    };
    client.on('window_click', packet => clicks.push(packet));
  });
  const running = launchWorker(t, port, {}, '26.3');
  const slots = () => running.events.findLast(e => e.type === 'bot_inventory')?.inventory.slots;
  await running.waitFor(events => events.some(e => e.type === 'ready') && slots()?.[36]?.name === 'stone');
  const set = ['copper_helmet', 'iron_chestplate', 'chainmail_leggings', 'diamond_boots'];
  for (const [index, name] of set.entries())
    game.write('set_player_inventory', { slotId: index + 9, contents: makeItem(name, index === 3 ? 13 : 0) });
  game.write('set_player_inventory', { slotId: 14, contents: makeItem('iron_axe') });
  game.write('set_player_inventory', { slotId: 40, contents: makeItem('shield') });
  await running.waitFor(() => set.every((name, index) => slots()?.[index + 5]?.name === name) &&
    slots()?.[14]?.name === 'iron_axe' && slots()?.[45]?.name === 'shield');
  assert.equal(slots()[8].maxDurability - slots()[8].durability, 13);
  assert.ok(clicks.some(packet => packet.cursorItem?.components?.some(component => component.type === 'damage')),
    'durability from the server stays in the hashed component patch while equipping');

  const items = slots().filter(Boolean).map(({ slot, count, fingerprint }) => ({ slot, count, fingerprint }));
  running.child.stdin.write(JSON.stringify({ type: 'inventory_drop', requestId: 'drop-26.3', items }) + '\n');
  await running.waitFor(events => events.some(e => e.type === 'chat_result' && e.requestId === 'drop-26.3'));
  const result = running.events.find(e => e.type === 'chat_result' && e.requestId === 'drop-26.3');
  assert.equal(result.error, undefined, JSON.stringify(result));
  await running.waitFor(() => slots().every(item => item === null));
  assert.deepEqual(clicks.filter(packet => packet.mode === 4).map(packet => packet.slot), items.map(item => item.slot));
  assert.deepEqual(running.events.filter(e => e.type === 'error'), []);
  assert.deepEqual(errors, []);
});

test('the Java 26.3 worker uses the iron axe on the nearby trunk instead of crossing the forest', { timeout: 18000 }, async t => {
  let game, makeItem;
  const digs = [], yawBeforeDig = new Set();
  const { port, errors } = await startJava263(t, (client, { Item, data, chunk, Vec3 }) => {
    game = client;
    makeItem = name => Item.toNotch(new Item(data.itemsByName[name].id, 1));
    for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++)
      chunk.setBlockStateId(new Vec3(x, 63, z), data.blocksByName.stone.defaultState);
    for (const [x, z] of [[2, 1], [10, 3]]) for (let y = 64; y <= 66; y++)
      chunk.setBlockStateId(new Vec3(x, y, z), data.blocksByName.oak_log.defaultState);
    client.on('block_dig', packet => {
      digs.push(packet);
      client.write('acknowledge_player_digging', { sequenceId: packet.sequence });
      if (packet.status === 3) client.write('block_change', { location: packet.location, type: data.blocksByName.air.defaultState });
    });
    client.on('look', packet => {
      if (!digs.length) yawBeforeDig.add(Math.round(packet.yaw));
    });
  });
  const running = launchWorker(t, port, {}, '26.3', { movement: { allowParkour: true, allowSprinting: true } });
  const inventory = () => running.events.findLast(e => e.type === 'bot_inventory')?.inventory;
  await running.waitFor(events => events.some(e => e.type === 'ready') && inventory()?.slots[36]?.name === 'stone');
  game.write('set_player_inventory', { slotId: 0, contents: makeItem('stick') });
  game.write('set_player_inventory', { slotId: 14, contents: makeItem('iron_axe') });
  await running.waitFor(() => inventory()?.slots[36]?.name === 'stick' && inventory()?.slots[14]?.name === 'iron_axe');
  running.child.stdin.write(JSON.stringify({ type: 'command', requestId: 'aim-26.3', message: 'work aim on 100' }) + '\n');
  await running.waitFor(events => events.some(e => e.type === 'chat_result' && e.requestId === 'aim-26.3'));
  assert.equal(running.events.find(e => e.type === 'chat_result' && e.requestId === 'aim-26.3').error, undefined);
  running.child.stdin.write(JSON.stringify({ type: 'command', requestId: 'wood-26.3', message: 'forest 14 2 logs plain' }) + '\n');
  await running.waitFor(events => events.some(e => e.type === 'gathering' && e.gathering.history?.at(-1)?.mined === 2));
  assert.equal(inventory().slots[inventory().selectedSlot].name, 'iron_axe');
  assert.ok(yawBeforeDig.size >= 4, '26.3 receives intermediate rotations before the first dig');
  assert.deepEqual(digs.filter(packet => packet.status === 0).map(p => p.location), [
    { x: 2, y: 64, z: 1 },
    { x: 2, y: 65, z: 1 },
  ]);
  assert.deepEqual(running.events.filter(e => e.type === 'error'), []);
  assert.deepEqual(errors, []);
});

for (const [species, quota] of [['spruce', 16], ['jungle', 17], ['jungle', 16], ['spruce', 0], ['jungle', 0]]) {
  test(`the Java 26.3 worker uses a staircase inside a 2×2 ${species} trunk (quota ${quota})`, { timeout: 50000 }, async t => {
    const digs = [], placements = [];
    const entrances = [[3, 4], [3, 5], [6, 4], [6, 5], [4, 3], [5, 3], [4, 6], [5, 6]];
    const hanging = species === 'jungle' && quota === 16;
    let game, makeItem, data;
    const { port, errors } = await startJava263(t, (client, setup) => {
      const { Item, chunk, Vec3 } = setup;
      game = client;
      data = setup.data;
      makeItem = (name, count = 1) => Item.toNotch(new Item(data.itemsByName[name].id, count));
      for (let x = 0; x < 13; x++) for (let z = 0; z < 13; z++)
        chunk.setBlockStateId(new Vec3(x, 63, z), data.blocksByName[species === 'spruce' ? 'podzol' : 'grass_block'].defaultState);
      for (const x of [4, 5]) for (const z of [4, 5]) for (let y = 64; y < 71; y++)
        chunk.setBlockStateId(new Vec3(x, y, z), data.blocksByName[`${species}_log`].defaultState);
      if (quota === 17) for (const [x, z] of entrances) {
        chunk.setBlockStateId(new Vec3(x, 64, z), data.blocksByName.grass_block.defaultState);
        chunk.setBlockStateId(new Vec3(x, 65, z), data.blocksByName.jungle_leaves.defaultState);
      }
      if (hanging) {
        const workerRequire = createRequire(require.resolve('@wp2508/mineflayer'));
        const Block = workerRequire('prismarine-block')(workerRequire('prismarine-registry')('26.3'));
        const { minStateId, maxStateId } = data.blocksByName.vine;
        const vineState = side => Array.from({ length: maxStateId - minStateId + 1 }, (_, i) => minStateId + i)
          .find(state => Block.fromStateId(state, 0).getProperties()[side]);
        for (const [x, z] of entrances) {
          const side = x === 3 ? 'east' : x === 6 ? 'west' : z === 3 ? 'south' : 'north';
          for (const y of [64, 65]) chunk.setBlockStateId(new Vec3(x, y, z), vineState(side));
        }
        chunk.setBlockStateId(new Vec3(6, 69, 5), vineState('west'));
      }
      client.on('block_dig', packet => {
        if (packet.status === 0) digs.push(packet.location);
        client.write('acknowledge_player_digging', { sequenceId: packet.sequence });
        if (packet.status === 3) client.write('block_change', { location: packet.location, type: data.blocksByName.air.defaultState });
      });
      client.on('block_place', packet => placements.push(packet));
    });
    const running = launchWorker(t, port, {}, '26.3', { movement: { maxDropDown: 2 } });
    const inventory = () => running.events.findLast(e => e.type === 'bot_inventory')?.inventory;
    await running.waitFor(events => events.some(e => e.type === 'ready') && inventory()?.slots[36]?.name === 'stone');
    game.write('set_player_inventory', { slotId: 0, contents: makeItem('netherite_axe') });
    game.write('set_player_inventory', { slotId: 1, contents: makeItem('dirt', 32) });
    await running.waitFor(() => inventory()?.slots[36]?.name === 'netherite_axe' && inventory()?.slots[37]?.name === 'dirt');
    running.child.stdin.write(JSON.stringify({ type: 'command', requestId: `wood-${species}`, message: `forest 16 ${quota} logs scaffold` }) + '\n');
    const last = () => running.events.findLast(e => e.type === 'gathering')?.gathering;
    await running.waitFor(() => last()?.history?.length || last()?.phase === 'paused' || placements.length);
    const detail = () => JSON.stringify({ status: last(), digs, placements,
      messages: running.events.filter(e => e.type === 'status').map(e => e.message).slice(-12) });
    assert.equal(placements.length, 0, detail());
    assert.equal(last().history?.at(-1)?.mined, quota || 28, detail());
    const logDigs = digs.filter(({ x, z }) => [4, 5].includes(x) && [4, 5].includes(z));
    assert.ok(logDigs[0]?.y > 64 && logDigs[1]?.y > 64, detail());
    assert.equal(logDigs.at(-1)?.y, 64, detail());
    if (hanging) {
      assert.ok(digs.some(({ x, y, z }) => y === 64 && entrances.some(([bx, bz]) => x === bx && z === bz)), detail());
      assert.ok(!digs.some(({ x, y, z }) => x === 6 && y === 69 && z === 5), detail());
    }
    assert.ok(running.events.some(e => e.type === 'status' && e.message?.includes('винтовой лестнице')), detail());
    assert.deepEqual(errors, []);
  });
}

test('the Java 26.3 worker sends punch when attacking with Custom PvP', { timeout: 15000 }, async t => {
  let game, data;
  const { port, errors } = await startJava263(t, (client, setup) => {
    game = client;
    data = setup.data;
  });
  const running = launchWorker(t, port, {}, '26.3', { combat: { enabled: true, engine: 'custom', style: 'melee' } });
  await running.waitFor(events => events.some(e => e.type === 'ready'));
  game.write('spawn_entity', { entityId: 42, objectUUID: '7a924d83-7d88-4e00-a41c-bdfd9c9d6417',
    type: data.entitiesByName.zombie.id, x: 2.2, y: 64, z: 0.5, velocity: { x: 0, y: 0, z: 0 },
    pitch: 0, yaw: 0, headPitch: 0, objectData: 0 });
  const strike = once(game, 'attack', { signal: t.signal });
  const swing = once(game, 'punch', { signal: t.signal });
  running.child.stdin.write(JSON.stringify({ type: 'command', requestId: 'attack-26.3', message: 'attack zombie' }) + '\n');
  await running.waitFor(events => events.some(e => e.type === 'chat_result' && e.requestId === 'attack-26.3'));
  const result = running.events.find(e => e.type === 'chat_result' && e.requestId === 'attack-26.3');
  assert.equal(result.error, undefined, JSON.stringify(result));
  await swing;
  const [packet] = await strike;
  assert.equal(packet.entityId, 42);
  assert.deepEqual(running.events.filter(e => e.type === 'error'), []);
  assert.deepEqual(errors, []);
});

test('a Java 26.3 viewer can take control, change worlds and reconnect with correctly encoded packets', { timeout: 15000 }, async t => {
  const changes = new EventEmitter();
  const modeChanges = [], receivedPositions = [], selectedSlots = [], closedWindows = [], relayErrors = [], joins = [];
  const upstreamChat = [];
  const playerId = '12345678-1234-0000-ffff-1234567890ff';
  const operatorCommands = Buffer.from([
    0x10, 3,                                 // declare_commands, three nodes
    0, 1, 1,                                 // root with child 1
    1, 1, 2, 4, ...Buffer.from('test'),       // literal with child 2
    6, 0, 3, ...Buffer.from('arg'), 59,       // executable argument with an unmapped 26.3 parser
    0,                                       // root index
  ]);
  let gameSequence;
  const { protocol, require263, port, errors } = await startJava263(t, (client, { data, chunk, Vec3 }) => {
    joins.push(client);
    chunk.setBlockStateId(new Vec3(1, 64, 1), data.blocksByName.oak_sign.defaultState);
    client.writeRaw(operatorCommands);
    client.write('player_info', {
      action: { add_player: true, update_listed: true },
      data: [{ uuid: playerId, player: { name: 'OtherPlayer', properties: [] }, listed: 1 }],
    });
    client.on('position', position => { receivedPositions.push(position); changes.emit('update'); });
    client.on('held_item_slot', ({ slotId }) => { selectedSlots.push(slotId); changes.emit('update'); });
    client.on('close_window', ({ windowId }) => { closedWindows.push(windowId); changes.emit('update'); });
    client.on('chat_message', ({ message }) => { upstreamChat.push(message); changes.emit('update'); });
    client.on('block_dig', packet => {
      gameSequence = packet.sequence;
      client.write('acknowledge_player_digging', { sequenceId: gameSequence });
    });
  });
  const mineflayer = require('@wp2508/mineflayer');
  const { createPlayerControl, localControlPorts } = require('./player-control.cjs');
  const { nameToMcOfflineUUID } = require263('minecraft-protocol/src/datatypes/uuid');
  const ownerId = nameToMcOfflineUUID('TestOwner').replaceAll('-', '');
  const otherId = nameToMcOfflineUUID('NotTheOwner').replaceAll('-', '');
  const profiles = new Map([[ownerId, 'TestOwner'], [otherId, 'NotTheOwner']]);
  const joined = new Map();
  const sessionService = createServer(async (request, response) => {
    if (request.method === 'POST') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const { accessToken, selectedProfile, serverId } = JSON.parse(Buffer.concat(chunks));
      if (accessToken !== `test-token-${selectedProfile}` || !profiles.has(selectedProfile)) {
        response.writeHead(403).end();
        return;
      }
      joined.set(serverId, selectedProfile);
      response.writeHead(204).end();
      return;
    }
    const query = new URL(request.url, 'http://127.0.0.1').searchParams;
    const id = joined.get(query.get('serverId'));
    const name = profiles.get(id);
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(name === query.get('username') ? { id, name, properties: [] } : {}));
  });
  sessionService.listen(0, '127.0.0.1');
  t.after(() => sessionService.close());
  await once(sessionService, 'listening');
  const yggdrasil = createRequire(require263.resolve('minecraft-protocol'))('yggdrasil');
  const realSessionService = yggdrasil.server;
  yggdrasil.server = options => realSessionService({ ...options, host: `http://127.0.0.1:${sessionService.address().port}` });
  t.after(() => { yggdrasil.server = realSessionService; });
  const bot = mineflayer.createBot({ host: '127.0.0.1', port, version: '26.3', username: 'TestOwner' });
  t.after(() => bot.end());
  const initialCommands = once(bot._client, 'declare_commands', { signal: t.signal });
  let resumed = 0;
  const relayOptions = {
    accountUuid: ownerId, serverKey: '["fixture.example",25565]',
    prepare: async () => () => { resumed++; },
    onStatus: status => { modeChanges.push(status); changes.emit('update'); },
    onError: error => { relayErrors.push(error); changes.emit('update'); },
  };
  const relay = createPlayerControl(bot, relayOptions);
  t.after(() => relay.close());
  await Promise.all([initialCommands, once(bot, 'spawn', { signal: t.signal })]);
  relay.start();
  async function waitFor(predicate) {
    while (!predicate()) {
      assert.deepEqual(relayErrors, []);
      await once(changes, 'update', { signal: t.signal });
    }
  }
  await waitFor(() => modeChanges.at(-1)?.address);
  const [localHost, localPortText] = modeChanges.at(-1).address.split(':');
  const localPort = Number(localPortText);
  assert.equal(localHost, '127.0.0.1');
  assert.ok(localControlPorts(relayOptions.serverKey, ownerId).includes(localPort));
  const connect = uuid => protocol.createClient(worker.createBotOptions({
    server: { host: localHost, port: localPort, version: '26.3' },
    connection: {},
    account: { mode: 'microsoft', username: profiles.get(uuid), uuid, accessToken: `test-token-${uuid}` },
  }));
  const stranger = connect(otherId);
  await once(stranger, 'end', { signal: t.signal });
  assert.equal(modeChanges.at(-1).mode, 'bot');

  const client = connect(ownerId);
  t.after(() => client.end());
  client.on('error', error => { relayErrors.push(error); changes.emit('update'); });
  const handshake = [], receivedCommands = [], displayNames = [], chat = [];
  let listedPlayer;
  client.on('packet', (packet, { state, name }, _raw, fullBuffer) => {
    if (state === 'configuration') handshake.push({ name, packet });
    if (state === 'play' && name === 'declare_commands') {
      receivedCommands.push(fullBuffer);
      changes.emit('update');
    }
    if (state === 'play' && name === 'player_info') {
      if (packet.action.update_display_name) displayNames.push({ packet, fullBuffer });
      if (packet.action.update_listed) listedPlayer = packet.data.find(entry => entry.uuid === playerId);
      changes.emit('update');
    }
    if (state === 'play' && ['system_chat', 'profileless_chat', 'player_chat'].includes(name)) {
      chat.push({ name, packet, fullBuffer });
      changes.emit('update');
    }
  });
  let teleports = 0, avatar = false, loadedChunks = 0, inventory, localSequence;
  client.on('spawn_entity', packet => { avatar = Boolean(packet.objectUUID); changes.emit('update'); });
  client.on('map_chunk', () => { loadedChunks++; changes.emit('update'); });
  client.on('window_items', packet => { inventory = packet; changes.emit('update'); });
  client.on('acknowledge_player_digging', packet => { localSequence = packet.sequenceId; changes.emit('update'); });
  client.on('position', ({ teleportId, x, y, z, yaw, pitch }) => {
    client.write('teleport_confirm', { teleportId, x, y, z, yaw, pitch });
    teleports++;
    changes.emit('update');
  });
  await waitFor(() => modeChanges.at(-1).mode === 'camera' && avatar && loadedChunks && teleports > 0 && receivedCommands.length === 1);
  assert.deepEqual(receivedCommands[0], operatorCommands);
  assert.ok(handshake.some(({ name }) => name === 'registry_data'));
  assert.deepEqual(handshake.slice(-3).map(({ name }) => name), ['feature_flags', 'tags', 'finish_configuration']);
  assert.deepEqual(handshake.at(-3).packet, fixtureFeatures);
  assert.deepEqual(handshake.at(-2).packet, fixtureTags);
  assert.equal(listedPlayer.player.name, 'OtherPlayer');
  assert.equal(listedPlayer.listed, 1);

  const serializer = protocol.createSerializer({ version: '26.3', isServer: true, state: 'play' });
  const { comp, list, string, simplify } = require263('prismarine-nbt');
  const javaWave = Buffer.from('eda0bdedb18b', 'hex');
  function javaPacket(name, params) {
    const buffer = serializer.createPacketBuffer({ name, params });
    // Java writes U+1F44B as two three-byte UTF-16 code units inside NBT.
    for (let offset = buffer.indexOf('______'); offset !== -1; offset = buffer.indexOf('______', offset + 6)) {
      javaWave.copy(buffer, offset);
    }
    return buffer;
  }
  const javaDisplayName = javaPacket('player_info', {
    action: { update_display_name: true },
    data: [{ uuid: playerId, displayName: string('______') }],
  });
  joins[0].writeRaw(javaDisplayName);
  await waitFor(() => displayNames.length === 1);
  assert.deepEqual(displayNames[0].fullBuffer, javaDisplayName);
  assert.equal(displayNames[0].packet.data[0].displayName.value, '\u{1f44b}');

  const style = comp({
    text: string('[+] ______'), color: string('#40bf80'),
    hover_event: comp({ action: string('show_text'), value: string('Details') }),
    click_event: comp({ action: string('suggest_command'), command: string('/msg OtherPlayer ') }),
  });
  const systemChat = javaPacket('system_chat', { content: style, isActionBar: false });
  const actionBar = javaPacket('system_chat', { content: style, isActionBar: true });
  const profilelessChat = javaPacket('profileless_chat', {
    message: style, name: string('OtherPlayer'), type: { chatType: 0 },
  });
  await waitFor(() => chat.at(-1)?.packet.content?.value.startsWith?.('.take'));
  const beforeCameraChat = chat.length;
  for (const packet of [systemChat, actionBar, profilelessChat]) joins[0].writeRaw(packet);
  await waitFor(() => chat.length >= beforeCameraChat + 3);
  assert.deepEqual(chat.slice(beforeCameraChat).map(entry => entry.fullBuffer), [systemChat, actionBar, profilelessChat]);
  assert.equal(chat.at(-2).packet.isActionBar, true);

  const sign = javaPacket('tile_entity_data', {
    location: { x: 1, y: 64, z: 1 }, action: 7,
    nbtData: comp({ front_text: comp({ messages: list(string(['______', '', '', ''])) }) }),
  });
  const overlays = [
    ['tile_entity_data', sign],
    ['set_title_text', javaPacket('set_title_text', { text: style })],
    ['scoreboard_objective', javaPacket('scoreboard_objective', { name: 'fixture', action: 0, displayText: style, type: 0 })],
    ['boss_bar', javaPacket('boss_bar', { entityUUID: playerId, action: 0, title: style, health: 1, color: 1, dividers: 0, flags: 0 })],
  ];
  for (const [name, packet] of overlays) {
    const received = once(client, `raw.${name}`, { signal: t.signal });
    joins[0].writeRaw(packet);
    assert.deepEqual((await received)[0], packet);
  }
  const Item = require263('prismarine-item')(bot.registry);
  const equipmentEntityId = 260;
  const equipmentHead = {
    slot: 5,
    item: {
      ...Item.toNotch(new Item(bot.registry.itemsByName.stone.id, 1)),
      addedComponentCount: 1, components: [{ type: 'custom_name', data: string('______abc') }],
    },
  };
  const emptyHand = { slot: 0, item: Item.toNotch(null) };
  const filledHand = { slot: 0, item: Item.toNotch(new Item(bot.registry.itemsByName.stone.id, 1)) };
  const equipmentPacket = equipments => javaPacket('entity_equipment', { entityId: equipmentEntityId, equipments });
  const multiSlot = equipmentPacket([emptyHand, equipmentHead]);
  const equipmentId = multiSlot[0];
  function watchEquipment(client) {
    const events = new EventEmitter();
    t.after(client.addPacketBodyObserver((packet, state) => {
      // The parsed-packet event has already lost the continuation bits.
      if (state === 'play' && packet[0] === equipmentId) events.emit('equipment', packet);
    }));
    return events;
  }
  const equipment = watchEquipment(client);
  const spawned = once(client, 'spawn_entity', { signal: t.signal });
  joins[0].write('spawn_entity', {
    entityId: equipmentEntityId, objectUUID: '12345678-0000-0000-ffff-123456789000',
    type: bot.registry.entitiesByName.armor_stand.id, x: 2, y: 64, z: 2,
    velocity: { x: 0, y: 0, z: 0 }, pitch: 0, yaw: 0, headPitch: 0, objectData: 0,
  });
  await spawned;
  assert.equal(multiSlot[3], 0x80);
  assert.equal(multiSlot.length - 5, 18);
  const receivedTogether = once(equipment, 'equipment', { signal: t.signal });
  const delimiter = serializer.createPacketBuffer({ name: 'bundle_delimiter', params: {} });
  for (const packet of [delimiter, multiSlot, delimiter]) joins[0].writeRaw(packet);
  assert.deepEqual((await receivedTogether)[0], multiSlot);
  const receivedHand = once(equipment, 'equipment', { signal: t.signal });
  const handUpdate = equipmentPacket([filledHand]);
  joins[0].writeRaw(handUpdate);
  assert.deepEqual((await receivedHand)[0], handUpdate);

  const inventoryLoaded = once(bot._client, 'window_items', { signal: t.signal });
  const items = Array.from({ length: 46 }, () => Item.toNotch(null));
  const stone = Item.toNotch(new Item(bot.registry.itemsByName.stone.id, 4));
  items[36] = { ...stone, addedComponentCount: 1, components: [{ type: 'custom_name', data: style }] };
  const axe = new Item(bot.registry.itemsByName.iron_axe.id, 1);
  items[37] = Item.toNotch(axe);
  items[45] = Item.toNotch(new Item(bot.registry.itemsByName.shield.id, 1));
  items[5] = Item.toNotch(new Item(bot.registry.itemsByName.iron_helmet.id, 1));
  joins[0].writeRaw(javaPacket('window_items', { windowId: 0, stateId: 4, items, carriedItem: Item.toNotch(null) }));
  await inventoryLoaded;

  const flags = { onGround: true, hasHorizontalCollision: false };
  const visibleGear = [];
  client.on('entity_equipment', packet => {
    if (packet.entityId === 0x40000000) { visibleGear.push(packet.equipments); changes.emit('update'); }
  });
  joins[0].write('held_item_slot', { slot: 1 });
  await waitFor(() => visibleGear.at(-1)?.[0].item.itemId === axe.type);
  assert.equal(visibleGear.at(-1)[1].item.itemId, bot.registry.itemsByName.shield.id);
  assert.equal(visibleGear.at(-1)[5].item.itemId, bot.registry.itemsByName.iron_helmet.id);
  joins[0].write('held_item_slot', { slot: 0 });
  await waitFor(() => visibleGear.at(-1)?.[0].item.itemId === stone.itemId);

  const relativeTurn = once(client, 'entity_move_look', { signal: t.signal });
  const headTurn = once(client, 'entity_head_rotation', { signal: t.signal });
  bot._client.write('position_look', { x: 1.5, y: 64, z: 0.5, yaw: 45, pitch: 0, flags });
  const [avatarMovement] = await relativeTurn;
  assert.equal(avatarMovement.entityId, 0x40000000);
  assert.equal(avatarMovement.delta.dX, 1);
  assert.equal(avatarMovement.yaw, 32);
  assert.deepEqual((await headTurn)[0], { entityId: 0x40000000, headYaw: 32 });
  const swing = once(client, 'animation', { signal: t.signal });
  bot.swingArm('right', true, true);
  assert.deepEqual((await swing)[0], { entityId: 0x40000000, animation: 0 });

  const pickup = { collectedEntityId: 261, collectorEntityId: bot.entity.id, pickupItemCount: 2 };
  const cameraPickup = once(client, 'collect', { signal: t.signal });
  joins[0].write('collect', pickup);
  assert.deepEqual((await cameraPickup)[0], { ...pickup, collectorEntityId: 0x40000000 });
  const otherPickup = once(client, 'collect', { signal: t.signal });
  joins[0].write('collect', { ...pickup, collectorEntityId: equipmentEntityId });
  assert.deepEqual((await otherPickup)[0], { ...pickup, collectorEntityId: equipmentEntityId });
  const hurt = once(client, 'hurt_animation', { signal: t.signal });
  joins[0].write('hurt_animation', { entityId: bot.entity.id, yaw: 20 });
  assert.deepEqual((await hurt)[0], { entityId: 0x40000000, yaw: 20 });
  const damage = { entityId: bot.entity.id, sourceTypeId: 0, sourceCauseId: equipmentEntityId + 1, sourceDirectId: 0 };
  const cameraDamage = once(client, 'damage_event', { signal: t.signal });
  joins[0].write('damage_event', damage);
  assert.deepEqual((await cameraDamage)[0], { ...damage, entityId: 0x40000000, sourcePosition: undefined });
  const permissions = { entityId: bot.entity.id, entityStatus: 27 };
  const cameraPermissions = once(client, 'entity_status', { signal: t.signal });
  joins[0].write('entity_status', permissions);
  assert.deepEqual((await cameraPermissions)[0], permissions);

  const location = { x: 0, y: 63, z: 0 };
  const breakStages = [];
  const recordCrack = packet => { breakStages.push(packet); changes.emit('update'); };
  client.on('block_break_animation', recordCrack);
  bot._client.write('block_dig', { status: 0, location, face: 1, sequence: 0 });
  await waitFor(() => breakStages.some(({ destroyStage }) => destroyStage > 0));
  assert.deepEqual(breakStages[0], { entityId: 0x40000000, location, destroyStage: 0 });
  bot._client.write('block_dig', { status: 2, location, face: 1, sequence: 0 });
  await waitFor(() => breakStages.at(-1)?.destroyStage === -1);
  assert.deepEqual(breakStages.at(-1), { entityId: 0x40000000, location, destroyStage: -1 });
  bot._client.write('block_dig', { status: 0, location, face: 1, sequence: 0 });
  await waitFor(() => breakStages.at(-1)?.destroyStage === 0);
  joins[0].write('block_break_animation', { entityId: bot.entity.id, location, destroyStage: 8 });
  await waitFor(() => breakStages.at(-1)?.destroyStage === 8);
  joins[0].write('block_change', { location, type: 0 });
  await waitFor(() => breakStages.at(-1)?.destroyStage === -1);
  client.off('block_break_animation', recordCrack);

  client.write('position', { x: 12, y: 64, z: 0.5, flags });
  client.write('held_item_slot', { slotId: 2 });
  client.chat('.take');
  await waitFor(() => modeChanges.at(-1).mode === 'player' && teleports > 1 && inventory);
  await waitFor(() => chat.at(-1)?.packet.content?.value.startsWith?.('Вы управляете'));
  const playerPickup = once(client, 'collect', { signal: t.signal });
  joins[0].write('collect', pickup);
  assert.deepEqual((await playerPickup)[0], pickup);
  const beforePlayerChat = chat.length;
  const playerChat = {
    globalIndex: 35, senderUuid: playerId, index: 10, signature: Buffer.alloc(256, 4),
    previousMessages: [], plainMessage: 'secret', timestamp: BigInt(Date.now()), salt: 0n,
    unsignedChatContent: style, type: { chatType: 2 },
    networkName: comp({ text: string('OtherPlayer ______'), color: string('gold') }),
    networkTargetName: string('TestOwner'), filterType: 0,
  };
  joins[0].writeRaw(javaPacket('player_chat', playerChat));
  joins[0].writeRaw(javaPacket('player_chat', { ...playerChat, globalIndex: 36, filterType: 1 }));
  joins[0].writeRaw(javaPacket('player_chat', { ...playerChat, globalIndex: 37, filterType: 2, filterTypeMask: [3n] }));
  joins[0].writeRaw(systemChat);
  await waitFor(() => chat.at(-1)?.fullBuffer.equals(systemChat));
  const [styledPlayer, filteredPlayer, lastChat] = chat.slice(beforePlayerChat);
  assert.deepEqual(chat.slice(beforePlayerChat).map(entry => entry.name), ['profileless_chat', 'profileless_chat', 'system_chat']);
  assert.ok(styledPlayer.fullBuffer.includes(javaWave));
  assert.deepEqual(simplify(styledPlayer.packet.message), {
    ...simplify(style), text: '[+] \u{1f44b}',
  });
  assert.deepEqual(simplify(styledPlayer.packet.name), { text: 'OtherPlayer \u{1f44b}', color: 'gold' });
  assert.deepEqual(styledPlayer.packet.type, { chatType: 2 });
  assert.equal(simplify(styledPlayer.packet.target), 'TestOwner');
  assert.equal(simplify(filteredPlayer.packet.message), '##cret');
  assert.deepEqual(lastChat.fullBuffer, systemChat);
  client.chat('Hello from the local viewer');
  await waitFor(() => upstreamChat.length > 0);
  assert.deepEqual(upstreamChat, ['Hello from the local viewer']);

  const clientSerializer = protocol.createSerializer({ version: '26.3', state: 'play' });
  const creativeItem = clientSerializer.createPacketBuffer({ name: 'set_creative_slot', params: {
    slot: 36, item: {
      itemCount: 1, itemId: bot.registry.itemsByName.stone.id, addedComponentCount: 1, removedComponentCount: 0,
      components: [{ type: 'custom_name', data: Buffer.concat([Buffer.from([8, 0, javaWave.length]), javaWave]) }],
      removeComponents: [],
    },
  } });
  const creativeGameMode = once(client, 'game_state_change', { signal: t.signal });
  joins[0].write('game_state_change', { reason: 'change_game_mode', gameMode: 1 });
  await creativeGameMode;
  const upstreamItem = once(joins[0], 'raw.set_creative_slot', { signal: t.signal });
  client.writeRaw(creativeItem);
  assert.deepEqual((await upstreamItem)[0], creativeItem);

  joins[0].writeRaw(operatorCommands);
  await waitFor(() => receivedCommands.length === 2);
  assert.deepEqual(receivedCommands[1], operatorCommands);
  assert.equal(inventory.stateId, 4);
  assert.equal(inventory.items[36].itemCount, 4);
  assert.deepEqual(simplify(inventory.items[36].components[0].data), { ...simplify(style), text: '[+] \u{1f44b}' });
  client.write('position', { x: 3, y: 64, z: 0.5, flags });
  await waitFor(() => receivedPositions.some(position => position.x === 3));
  assert.equal(bot.entity.position.x, 3);
  assert.equal(receivedPositions.some(position => position.x === 12), false);
  client.write('held_item_slot', { slotId: 4 });
  await waitFor(() => selectedSlots.includes(4));
  assert.equal(bot.quickBarSlot, 4);
  const { getNextSequence } = require263('./lib/interaction_sequence.js');
  const previousSequence = getNextSequence(bot);
  client.write('block_dig', { status: 0, location: { x: 2, y: 63, z: 0 }, face: 1, sequence: 1 });
  await waitFor(() => localSequence !== undefined);
  assert.equal(gameSequence, previousSequence + 1);
  assert.equal(localSequence, 1);

  async function openChest(id) {
    const opened = once(bot, 'windowOpen', { signal: t.signal });
    const packet = javaPacket('open_window', { windowId: id, inventoryType: 0, windowTitle: style });
    const rendered = once(client, 'raw.open_window', { signal: t.signal });
    joins[0].writeRaw(packet);
    joins[0].write('window_items', {
      windowId: id, stateId: 1, items: Array.from({ length: 45 }, () => Item.toNotch(null)), carriedItem: Item.toNotch(null),
    });
    await opened;
    assert.deepEqual((await rendered)[0], packet);
  }
  await openChest(7);
  assert.equal(bot.currentWindow.id, 7);
  client.write('close_window', { windowId: 7 });
  await waitFor(() => closedWindows.includes(7));
  assert.equal(bot.currentWindow, null);

  await openChest(8);
  const closedInViewer = once(client, 'close_window', { signal: t.signal });
  await relay.switchMode('bot');
  assert.equal((await closedInViewer)[0].windowId, 8);
  await waitFor(() => modeChanges.at(-1).mode === 'camera');
  await waitFor(() => closedWindows.includes(8));
  assert.equal(resumed, 1);
  assert.equal(bot.quickBarSlot, 4);
  assert.deepEqual(selectedSlots.filter(slot => slot === 2 || slot === 4), [4]);
  assert.deepEqual(closedWindows, [7, 8]);
  client.chat('.camera');
  await waitFor(() => teleports > 2);
  client.chat('.take');
  await waitFor(() => modeChanges.at(-1).mode === 'player');
  client.end();
  await waitFor(() => modeChanges.at(-1).mode === 'bot');
  assert.equal(resumed, 2);

  const rejoined = connect(ownerId);
  t.after(() => rejoined.end());
  const restoredEquipment = once(watchEquipment(rejoined), 'equipment', { signal: t.signal });
  rejoined.on('error', error => { relayErrors.push(error); changes.emit('update'); });
  rejoined.on('position', packet => rejoined.write('teleport_confirm', packet));
  const restoredSign = await once(rejoined, 'raw.tile_entity_data', { signal: t.signal });
  assert.deepEqual(restoredSign[0], sign);
  assert.deepEqual((await restoredEquipment)[0], equipmentPacket([filledHand, equipmentHead]));
  await waitFor(() => modeChanges.at(-1).mode === 'camera');
  await relay.switchMode('take');
  const { loginPacket } = require263('minecraft-data')('26.3');
  const dimensions = loginPacket.dimensionCodec['minecraft:dimension_type'].entries;
  const Chunk = require263('prismarine-chunk')('26.3');
  const upstreamClient = joins[0];
  const playerPosition = x => ({ x, y: 64, z: 0.5, flags });
  const unexpectedPosition = -1000;
  function loadWorld(worldState, x, teleportId) {
    const shape = simplify(dimensions[worldState.dimension].value);
    const column = new Chunk({ minY: shape.min_y, worldHeight: shape.height });
    upstreamClient.write('position', { ...playerPosition(x), yaw: 90, pitch: 0, flags: 0, teleportId, dx: 0, dy: 0, dz: 0 });
    upstreamClient.write('update_view_position', { chunkX: Math.floor(x / 16), chunkZ: 0 });
    upstreamClient.write('game_state_change', { reason: 'level_chunks_load_start', gameMode: 0 });
    upstreamClient.write('chunk_batch_start', {});
    upstreamClient.write('map_chunk', {
      x: Math.floor(x / 16), z: 0, heightmaps: [], chunkData: column.dump(), blockEntities: [],
      skyLightMask: Buffer.alloc(0), blockLightMask: Buffer.alloc(0),
      emptySkyLightMask: Buffer.alloc(0), emptyBlockLightMask: Buffer.alloc(0), skyLight: [], blockLight: [],
    });
    upstreamClient.write('chunk_batch_finished', { batchSize: 1 });
  }
  async function verifyMovement(x) {
    rejoined.write('position', playerPosition(x));
    await waitFor(() => receivedPositions.some(position => position.x === x));
    assert.equal(receivedPositions.some(position => position.x === unexpectedPosition), false);
    assert.equal(rejoined.state, 'play');
    assert.equal(upstreamClient.state, 'play');
    assert.equal(modeChanges.at(-1).mode, 'player');
  }

  for (const [index, [name, dimension]] of [
    ['minecraft:the_nether', 3], ['minecraft:the_end', 2], ['minecraft:overworld', 0], ['fixture:market', 0],
  ].entries()) {
    if (name === 'minecraft:overworld') {
      const credits = once(rejoined, 'game_state_change', { signal: t.signal });
      upstreamClient.write('game_state_change', { reason: 'win_game', gameMode: 0 });
      assert.equal((await credits)[0].reason, 'win_game');
      const exitCredits = once(upstreamClient, 'client_command', { signal: t.signal });
      rejoined.write('client_command', { actionId: 0 });
      assert.equal((await exitCredits)[0].actionId, 0);
    }
    const worldState = { ...loginPacket.worldState, name, dimension };
    const respawn = once(rejoined, 'respawn', { signal: t.signal });
    upstreamClient.write('respawn', { worldState, copyMetadata: 3 });
    assert.equal((await respawn)[0].worldState.name, name);
    rejoined.write('position', playerPosition(unexpectedPosition));
    const x = 32 + index * 16;
    const correction = once(rejoined, 'position', { signal: t.signal });
    const batch = once(rejoined, 'chunk_batch_finished', { signal: t.signal });
    loadWorld(worldState, x, index + 2);
    assert.equal((await correction)[0].x, x);
    assert.equal((await batch)[0].batchSize, 1);
    await verifyMovement(x + 1);
  }
  assert.equal(resumed, 2);

  await relay.switchMode('bot');
  assert.equal(resumed, 3);
  const automaticExit = once(upstreamClient, 'client_command', { signal: t.signal });
  upstreamClient.write('game_state_change', { reason: 'win_game', gameMode: 0 });
  assert.equal((await automaticExit)[0].actionId, 0);
  const cameraRespawn = once(rejoined, 'respawn', { signal: t.signal });
  const cameraPosition = once(rejoined, 'position', { signal: t.signal });
  const cameraAvatar = once(rejoined, 'spawn_entity', { signal: t.signal });
  upstreamClient.write('respawn', { worldState: loginPacket.worldState, copyMetadata: 3 });
  loadWorld(loginPacket.worldState, 100, 6);
  assert.equal((await cameraRespawn)[0].worldState.gamemode, 'spectator');
  assert.equal((await cameraPosition)[0].x, 100);
  assert.equal((await cameraAvatar)[0].entityId, 0x40000000);
  const takePosition = once(rejoined, 'position', { signal: t.signal });
  await relay.switchMode('take');
  await takePosition;

  // Allow the upstream backend to finish before the local client acknowledges
  // either phase. The relay must queue each phase in order on the same socket.
  const delayedAcks = new Map();
  const write = rejoined.write.bind(rejoined);
  rejoined.write = (name, params) => {
    if (name === 'configuration_acknowledged' || name === 'finish_configuration') {
      const packet = rejoined.serializer.createPacketBuffer({ name, params });
      delayedAcks.set(name, () => rejoined.writeRaw(packet));
      changes.emit('update');
    } else {
      write(name, params);
    }
  };
  const worldLogin = once(rejoined, 'login', { signal: t.signal });
  const serverCorrection = once(rejoined, 'position', { signal: t.signal });
  const serverBatch = once(rejoined, 'chunk_batch_finished', { signal: t.signal });
  const configurationFeatures = once(rejoined, 'feature_flags', { signal: t.signal });
  upstreamClient.once('configuration_acknowledged', () => { upstreamClient.state = 'configuration'; });
  const acknowledged = once(upstreamClient, 'configuration_acknowledged', { signal: t.signal });
  upstreamClient.write('start_configuration', {});
  await acknowledged;
  for (const registry of Object.values(loginPacket.dimensionCodec)) upstreamClient.write('registry_data', registry);
  upstreamClient.once('finish_configuration', () => { upstreamClient.state = 'play'; });
  const configured = once(upstreamClient, 'finish_configuration', { signal: t.signal });
  // The fixture's finish writer also sends the feature flags and tags.
  upstreamClient.write('finish_configuration', {});
  await configured;
  const targetWorld = { ...loginPacket.worldState, name: 'fixture:backend' };
  upstreamClient.write('login', { ...loginPacket, entityId: 42, onlineMode: false, worldState: targetWorld });
  loadWorld(targetWorld, 160, 7);
  await waitFor(() => delayedAcks.has('configuration_acknowledged'));
  delayedAcks.get('configuration_acknowledged')();
  assert.deepEqual((await configurationFeatures)[0], fixtureFeatures);
  await waitFor(() => delayedAcks.has('finish_configuration'));
  await assert.rejects(relay.switchMode('bot'), /Дождитесь загрузки мира/);
  delayedAcks.get('finish_configuration')();
  const [newLogin] = await worldLogin;
  assert.equal(newLogin.entityId, 42);
  assert.equal(newLogin.worldState.name, targetWorld.name);
  assert.equal(newLogin.worldState.gamemode, targetWorld.gamemode);
  assert.equal((await serverCorrection)[0].x, 160);
  assert.equal((await serverBatch)[0].batchSize, 1);
  await verifyMovement(161);
  assert.equal(resumed, 3);
  assert.equal(joins.length, 1);
  assert.deepEqual(errors, []);
  assert.deepEqual(relayErrors, []);

  relay.close();
  const restarted = createPlayerControl(bot, relayOptions);
  t.after(() => restarted.close());
  restarted.start();
  await waitFor(() => modeChanges.at(-1)?.address);
  assert.equal(modeChanges.at(-1).address, `${localHost}:${localPort}`);
});

test('launcher Fabric adapter opens a mod menu and restores tables on disconnect', { timeout: 15000 }, async t => {
  const version = '1.21.4', registries = moddedRegistries(version);
  const { server, port, data } = await startServer(t, { version, era: 'config-direct-attributes', registries });
  const mineflayer = require('mineflayer');
  const bot = mineflayer.createBot({ host: '127.0.0.1', port, username: 'MenuTest', auth: 'offline', version: false, logErrors: false });
  t.after(() => bot.end());
  const errors = [];
  bot.on('error', error => errors.push(error));
  const fabric = fabricSupport.installFabricSupport(bot);
  assert.equal(fabricSupport.installFabricSupport(bot), fabric);
  await once(bot, 'spawn', { signal: t.signal });
  assert.equal(bot.registry.itemsByName['testmod:gadget'].modded, true);
  const opened = once(bot, 'windowOpen', { signal: t.signal });
  openMenu(Object.values(server.clients)[0], data, { inventoryType: registries.get('minecraft:menu').get('testmod:crate') });
  const [window] = await opened;
  assert.equal(window.type, 'testmod:crate');
  assert.equal(window.inventoryStart, 27);
  const ended = once(bot, 'end', { signal: t.signal });
  bot.end();
  await ended;
  assert.equal(bot.registry.itemsByName['testmod:gadget'], undefined);
  assert.equal(fabric.adaptation, undefined);
  assert.deepEqual(errors, []);
});

test('launcher worker negotiates Fabric again after a reconnect', { timeout: 20000 }, async t => {
  const version = '1.21.4';
  const { server, port, seen } = await startServer(t, { version, era: 'config-direct-attributes', registries: moddedRegistries(version) });
  const running = launchWorker(t, port, { autoReconnect: true, reconnectDelayMs: 1000, maxReconnectAttempts: 2 });
  await running.waitFor(events => events.some(e => e.type === 'ready'));
  Object.values(server.clients)[0].end('fixture restart');
  await running.waitFor(events => events.filter(e => e.type === 'ready').length === 2);
  assert.equal(seen.acks, 2);
  assert.equal(running.events.filter(e => e.message?.includes('Fabric registry sync complete')).length, 2);
  assert.deepEqual(running.events.filter(e => e.type === 'error'), [{ type: 'error', error: 'kicked: fixture restart' }]);
});

test('Fabric timeouts allow reconnect but malformed protocol errors stop retries', () => {
  assert.equal(worker.isPermanentConnectionError('FABRIC_TIMEOUT: handshake deadline'), false);
  assert.equal(worker.isPermanentConnectionError('FABRIC_INVALID_PACKET: invalid payload'), true);
});
