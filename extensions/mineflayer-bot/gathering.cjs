const { NestedStateMachine, StateTransition } = require("mineflayer-statemachine");
const { Tool } = require("mineflayer-tool");
const { scanMine, createMineIndex } = require("./gathering-scan.cjs");
const { Vec3 } = require("vec3");
const {
  goals,
  waitForMiningGround,
  installMiningToolMaterials,
  miningBlock,
  getItemEnchantments,
  NavigationError,
  NavigationTaskError,
} = require("./pathfinder.cjs");
const plan = require("./gathering-plan.cjs");
const { createGatheringDefense } = require("./gathering-defense.cjs");
const storage = require("./gathering-storage.cjs");
const farming = require("./farming.cjs");
const crewTools = require("./fleet-crew.cjs");
const { withStorageTurn } = require("./fleet-storage.cjs");
const { containerClick: warehouseClick, activateContainer, blockingPlayers, leaveContainerTop, storageMoveOptions } = require("./warehouse-geometry.cjs");

const SAPLING_SOIL = new Set([
  "dirt", "grass_block", "podzol", "coarse_dirt", "rooted_dirt", "mud", "moss_block", "pale_moss_block",
]);
const WIDE_TRUNKS = new Set(["spruce_log", "jungle_log", "dark_oak_log", "pale_oak_log"]);
const CORNERS = [[0, 0], [1, 0], [1, 1], [0, 1]];
const fullSupport = (block) => block?.shapes?.some(([x1, y1, z1, x2, y2, z2]) =>
  x1 === 0 && y1 === 0 && z1 === 0 && x2 === 1 && y2 === 1 && z2 === 1) &&
  !plan.FLUIDS.has(block.name) && block.name !== "magma_block" && !block.getProperties?.().waterlogged;
const spiralGround = block => fullSupport(block) && !plan.isWood(block.name) && !plan.isLeaves(block.name) &&
  !plan.PROTECTED.test(block.name);
const forestVine = block => block?.name === "vine";
const forestFoliage = name => name === "vine" || plan.isLeaves(name || "");
const openSpiralCell = block => block?.boundingBox === "empty" && !forestVine(block) && !plan.FLUIDS.has(block.name) &&
  !block.getProperties?.().waterlogged && !/fire|berry_bush|powder_snow|cobweb/.test(block.name);
const VINE_SIDES = { east: [1, 0, 0], west: [-1, 0, 0], up: [0, 1, 0], south: [0, 0, 1], north: [0, 0, -1] };
function saplingFor(registry, log) {
  const match = /^(oak|spruce|birch|jungle|acacia|dark_oak|cherry|pale_oak|mangrove)_log$/.exec(log);
  if (!match) return null;
  const name = match[1] === "mangrove" ? "mangrove_propagule" : `${match[1]}_sapling`;
  return registry.itemsByName?.[name] && registry.blocksByName?.[name] ? name : null;
}

class WorkError extends NavigationTaskError {
  constructor(message, resumeOnRecovery = false) {
    super(message);
    this.name = "WorkError";
    this.resumeOnRecovery = resumeOnRecovery;
  }
}
class Interrupted extends NavigationTaskError {
  constructor() {
    super("Задача прервана");
    this.name = "Interrupted";
  }
}
class InventoryFull extends NavigationTaskError {
  constructor() {
    super("Нет места для блоков при прокладке пути");
    this.name = "InventoryFull";
  }
}
const CONTAINER_REACH = 4;
const FOREST_STALL_MS = 4000;
const PICKUP_SETTLE_MS = 750;
const NO_SPRINT = { allowSprinting: false, allowJumpSprint: false, allowLowCeilingJumps: false };
const FOREST_WALK = { ...NO_SPRINT, allowParkour: false };
const CARDINAL = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const ESCAPE_TERRAIN = new Set([
  "sand", "red_sand", "sandstone", "red_sandstone", "gravel", "dirt", "grass_block", "coarse_dirt",
  "stone", "deepslate", "tuff", "andesite", "diorite", "granite", "clay", "terracotta", "netherrack",
]);

// Scouting only needs to arrive above or below the place: the horizontal
// distance decides. Being a GoalNear keeps distant-goal prefix routing, so a
// scout walks to the loaded chunk frontier instead of failing on unloaded terrain.
class GoalScout extends goals.GoalNear {
  isEnd(node) {
    return this.distHeuristic(node) <= this.distance;
  }
  distHeuristic(node) {
    const pos = node.exitPos ?? node;
    return Math.hypot(this.x - pos.x, this.z - pos.z);
  }
}

class GoalContainerAccess extends goals.GoalNear {
  constructor(position, canInteractAt) {
    const center = position.offset(0.5, 0.5, 0.5);
    super(center.x, center.y, center.z, CONTAINER_REACH);
    this.canInteractAt = canInteractAt;
  }
  isEnd(node) {
    const feet = node.exitPos || new Vec3(node.x + 0.5, node.y, node.z + 0.5);
    return this.canInteractAt(feet);
  }
}

const PHASES = [
  "idle",
  "scan",
  "move",
  "equip",
  "dig",
  "farming",
  "pickup",
  "deposit",
  "deliver",
  "return",
  "explore",
  "paused",
];
const LABELS = {
  idle: "ожидание",
  scan: "поиск",
  move: "подход",
  equip: "инструмент",
  dig: "добыча",
  farming: "работа на грядках",
  pickup: "сбор дропа",
  deposit: "выгрузка",
  deliver: "несёт добычу владельцу",
  return: "возвращается к работе",
  explore: "разведка новых мест",
  paused: "пауза",
};

function createGatheringController(bot, options = {}, hooks = {}) {
  const settings = { ...plan.DEFAULTS, ...options, ...plan.passageSettings(options),
    ...plan.defenseSettings(options), ...plan.aimSettings(options) };
  settings.storageGroups = storage.normalizeStorageGroups(options.storageGroups);
  const onStatus = hooks.onStatus || (() => {});
  const onProgress = hooks.onProgress || (() => {});
  const now = hooks.now || Date.now;
  installMiningToolMaterials(bot);
  const tool = bot.tool || new Tool(bot);
  bot.tool = tool;
  // The published tool plugin predates item components. Use modern enchants
  // while retaining its getDigTime API and harvest-based selection.
  tool.getDigTime = (block, item) => {
    const eye = bot.blockAt(bot.entity.position.offset(0, bot.entity.eyeHeight || 1.62, 0));
    const helmet = bot.inventory.slots?.[bot.getEquipmentDestSlot?.("head")];
    return miningBlock(block, bot.registry).digTime(
      item?.type ?? null,
      bot.game?.gameMode === "creative",
      eye?.name === "water" || eye?.name === "flowing_water",
      !bot.entity.onGround,
      getItemEnchantments(item, bot.registry).concat(getItemEnchantments(helmet, bot.registry)),
      bot.entity.effects || {},
    );
  };
  let task = null,
    nextId = 1,
    desired = "idle",
    pending = false,
    disposed = false;
  let revision = 0,
    abort = new AbortController(),
    work = Promise.resolve();
  let pausedReason = "",
    survivalPaused = false,
    pauseRequested = false;
  let target = null,
    lastBlock = null,
    pickupOnly = false,
    chest = null;
  let movementSettings = null,
    chestWindow = null,
    reportAt = 0;
  let deliveryContext = null;
  let storageInspectionPaused = false;
  let storageWalking = false;
  let forestPlacing = false;
  let depositDetail = "";
  let storageTurn = null;
  let cachedStorageGroups = null, cachedChest = null, cachedStoragePositions = [];
  let clearCancelledOpen = () => {};
  let storagePick = null, transferTask = Promise.resolve();
  const storageStatus = new Map();
  const hasStorage = () => Boolean(chest) || settings.storageGroups.some((group) => group.enabled && group.chests.length && group.filters.length);
  const queue = [],
    history = [],
    areas = new Map(),
    corners = new Map();
  const trackedDrops = new Map(),
    picked = new Map();
  const originalDig = bot.dig.bind(bot);
  const torchSites = new Map();
  const passageFloors = new Map();
  let torchAttempt = null;
  // Fleet crew link (one per worker process). `site` is the work site this bot
  // has leased from the crew hub: a tree, an ore cell or a farm plot.
  const crew = hooks.crew || null;
  let site = null;
  // Where the owner was last visible: the way home for a delivery from afar.
  let ownerSeen = null;
  let ownerDimension = crewTools.dimensionOf(bot);
  function rememberOwner(owner) {
    const dim = crewTools.dimensionOf(bot);
    if (dim !== ownerDimension) {
      ownerSeen = null;
      ownerDimension = dim;
    }
    if (owner?.position && owner.isValid !== false) ownerSeen = owner.position.clone();
  }
  // Passage floors dug by other crew bots (shared through the hub) and our
  // own floors waiting to be shared. Nobody digs a floor out of a tunnel or a
  // staircase that another bot needs for its way back.
  const sharedFloors = new Set();
  let sharedForestSupports = new Set();
  const floorOutbox = [];
  let floorCursor = { seq: 0, epoch: "", dim: "" };
  let playerSupports = { at: -Infinity, keys: new Set() };
  function underPlayer(key) {
    if (now() - playerSupports.at > 400) {
      const keys = new Set();
      for (const entity of Object.values(bot.entities || {})) {
        if (entity === bot.entity || entity.type !== "player" || entity.isValid === false || !entity.position) continue;
        // The owner watches from close by; only fellow bots need their footing kept.
        if (hooks.isOwner?.(entity.username)) continue;
        const { x, y, z } = entity.position;
        for (const bx of new Set([Math.floor(x - 0.3), Math.floor(x + 0.3)]))
          for (const bz of new Set([Math.floor(z - 0.3), Math.floor(z + 0.3)]))
            keys.add(`${bx},${Math.floor(y) - 1},${bz}`);
      }
      playerSupports = { at: now(), keys };
    }
    return playerSupports.keys.has(key);
  }
  // Blocks the crew must keep: transient, so they redirect a route instead of
  // pausing the job like a real safety problem does.
  function crewProtected(block) {
    if (!crew || !block) return null;
    const key = plan.key(block.position);
    if (sharedFloors.has(key)) return "Пол прохода другого бота";
    if (sharedForestSupports.has(key)) return "Временная опора другого бота";
    if (underPlayer(key)) return "На блоке стоит другой бот";
    return null;
  }
  function matchesTarget(block) {
    const spiral = task.forestSpiral;
    const inSpiral = spiral && block && task.names.includes(block.name) && withinSpiralWork(spiral, block);
    return (plan.matches(task, block) || inSpiral) &&
      !(task.kind === "forest" && (forestSupport(block) || sharedForestSupports.has(plan.key(block.position)))) &&
      !(torchSites.has(plan.key(block.position)) && /^(wall_)?torch$/.test(block.name));
  }
  function forestSupport(block) {
    return block && task.scaffolds.get(plan.key(block.position)) === block.type;
  }
  function forestMaterial(item) {
    return task.forestWood?.has(item.name) && bot.registry.blocksByName[item.name];
  }
  function forestScaffoldItems(items) {
    const wood = items.filter(item => item.count > 0 && forestMaterial(item));
    return [...wood, ...items.filter(item => item.count > 0 && plan.SCAFFOLD_ITEMS.has(item.name))];
  }
  const forestPlacementItems = items => forestPlacing ? forestScaffoldItems(items) : undefined;
  function trackDig(block, temporary = false) {
    lastBlock = block.position.clone();
    task.digSites ||= new Map();
    for (const [key, site] of task.digSites)
      if (now() - site.time > 5000) task.digSites.delete(key);
    task.digSites.set(plan.key(block.position), { position: lastBlock, time: now(), name: block.name, temporary });
    task.lastDigAt = now();
    // Remember where a trunk stood so a sapling can replace the felled tree.
    if (task.kind !== "forest" || temporary || !plan.isWood(block.name)) return;
    task.forestWood ||= new Set();
    task.forestWood.add(block.name);
    if (task.replantSaplings) {
      const soil = bot.blockAt(block.position.offset(0, -1, 0));
      const sapling = saplingFor(bot.registry, block.name);
      if (sapling && soil && SAPLING_SOIL.has(soil.name) &&
          !task.largeTreeSoils?.has(plan.key(soil.position)) && !/^(dark|pale)_oak_log$/.test(block.name)) {
        task.saplings ||= new Map();
        task.saplings.set(plan.key(soil.position), { soils: [soil.position.clone()], sapling,
          trunk: task.forestTrunk, log: block.name });
      }
    }
  }
  function travelRouting() {
    return task?.kind === "deliver" || task?.kind === "deposit" ||
      machine.activeState === states.deposit;
  }
  function routeBreakReason(block) {
    if ((travelRouting() || storageWalking) && protectsStorageBlock(block)) return "Готовый подход к складу";
    const travel = travelRouting();
    if (!travel && task?.kind === "forest" && forestSupport(block)) return "Временная опора для рубки";
    if (!travel && (!task?.routeDig || !plan.insideTask(task, block.position)))
      return "Блок вне области добычи";
    if (!travel && task.kind === "forest" && !plan.isWood(block.name) && !forestFoliage(block.name))
      return "Блок не относится к дереву";
    if (!travel && task.kind === "forest" && machine.activeState === states.move &&
        plan.isWood(target?.name || "") && plan.isWood(block.name))
      return "Бревно обрабатывается отдельно от расчистки прохода";
    if (!travel && passageFloors.get(plan.key(block.position)) === block.type) return "Пол готового прохода";
    const unsafe = plan.safetyReason(bot, block);
    if (unsafe) return unsafe;
    if (!(task.kind === "forest" && forestVine(block)) && plan.supportBlock(bot, block)) {
      const ownSupport = task.kind === "deliver" && task.deliveryPhase === "return" &&
        task.scaffolds.get(plan.key(block.position)) === block.type;
      const landing = bot.blockAt(block.position.offset(0, -1, 0));
      if (!ownSupport || landing?.boundingBox !== "block" || plan.FLUIDS.has(landing.name))
        return "Опора под ногами";
    }
    return null;
  }
  function handlesDigTool() {
    return Boolean(task && (travelRouting() ||
      (task.routeDig && [states.move, states.pickup, states.explore].includes(machine.activeState))));
  }
  async function routeDig(block, ...args) {
    if (!handlesDigTool()) return originalDig(block, ...args);
    const signal = abort.signal;
    guard(signal);
    const travel = travelRouting();
    if (!travel && (task.kind === "mine" || task.tunnel)) {
      for (const floor of bot.pathfinder.currentMove?.metadata?.excavationFloors || []) {
        const support = bot.blockAt(floor);
        if (support?.boundingBox !== "block") continue;
        const floorKey = plan.key(floor);
        if (crew && !passageFloors.has(floorKey)) floorOutbox.push(floorKey);
        passageFloors.set(floorKey, support.type);
      }
    }
    if (!travel && task.count && task.mined >= task.count && matchesTarget(block))
      throw new Error("Количество целевых блоков уже достигнуто");
    // The planner already avoids other bots' floors unless there is no other
    // way. Only a block somebody stands on is refused outright.
    if (crew && underPlayer(plan.key(block.position)))
      throw new Error("На блоке стоит другой бот; прокладываю путь иначе");
    const unsafe = routeBreakReason(block);
    if (unsafe) throw new WorkError(`Нельзя безопасно проложить путь: ${unsafe}`);
    if (!travel && task.kind === "forest" && forestVine(block)) return cutForestVine(block, signal);
    if (!travel && inventoryFull()) throw new InventoryFull();
    await selectTool(block, signal);
    if (bot.setControlState)
      await waitForMiningGround(bot, () => {
        guard(signal);
        return false;
      });
    trackDig(block);
    const loose = plan.FALLING.test(bot.blockAt(block.position.offset(0, 1, 0))?.name || "");
    await digWithAim(block, visibleFace(block) || args[1] || "raycast", signal);
    guard(signal);
    if (!travel && matchesTarget(block)) task.mined++;
    if (loose) await settleFalling(block.position, signal);
    if (!travel && (task.kind === "mine" || task.tunnel)) await lightPassage(signal);
  }
  // Gravel and sand above a dug cell fall into it. Keep digging the cell until
  // the column is spent, so the route really is clear when the bot walks on.
  async function settleFalling(position, signal) {
    for (let round = 0; round < 12; round++) {
      let landed = null;
      for (let poll = 0; poll < 18 && !landed; poll++) {
        const current = bot.blockAt(position);
        if (current && plan.FALLING.test(current.name)) landed = current;
        else await wait(50, signal);
      }
      guard(signal);
      if (!landed || plan.safetyReason(bot, landed) || !bot.canDigBlock(landed)) return;
      await selectTool(landed, signal);
      trackDig(landed);
      await digWithAim(landed, visibleFace(landed) || "raycast", signal);
      guard(signal);
    }
  }
  // What the owner does by hand when a bot is stuck: open a one-wide, two-high
  // doorway in the direction of the destination. Every block passes the same
  // safety and ownership checks as route excavation.
  async function clearWayToward(point, signal) {
    if (!task || !point || !bot.entity.onGround) return false;
    if (!travelRouting() && !task.routeDig) return false;
    const feet = bot.entity.position.floored();
    const dx = point.x - bot.entity.position.x, dz = point.z - bot.entity.position.z;
    const along = [Math.sign(dx), 0], across = [0, Math.sign(dz)];
    const directions = (Math.abs(dx) >= Math.abs(dz) ? [along, across] : [across, along])
      .filter(([x, z]) => x || z);
    const blocksWay = block => block?.boundingBox === "block" || (task.kind === "forest" && forestVine(block));
    for (const [x, z] of directions) {
      const blocking = [feet.offset(x, 1, z), feet.offset(x, 0, z)]
        .map((position) => bot.blockAt(position))
        .filter(blocksWay);
      if (!blocking.length) continue;
      if (blocking.some((block) => routeBreakReason(block) || (crew && underPlayer(plan.key(block.position))) ||
          !bot.canDigBlock(block) || (!travelRouting() && task.count && task.mined >= task.count && matchesTarget(block))))
        continue;
      if (!travelRouting() && inventoryFull()) throw new InventoryFull();
      for (const block of blocking) {
        guard(signal);
        const live = bot.blockAt(block.position);
        if (!blocksWay(live)) continue;
        if (task.kind === "forest" && forestVine(live)) {
          await cutForestVine(live, signal);
          continue;
        }
        await selectTool(live, signal);
        if (bot.setControlState)
          await waitForMiningGround(bot, () => {
            guard(signal);
            return false;
          });
        trackDig(live);
        const loose = plan.FALLING.test(bot.blockAt(live.position.offset(0, 1, 0))?.name || "");
        await operation(() => digWithAim(live, visibleFace(live) || "raycast", signal), signal,
          Math.max(settings.operationTimeoutMs, tool.getDigTime(live, bot.heldItem) + 5000));
        if (!travelRouting() && matchesTarget(live)) task.mined++;
        if (loose) await settleFalling(live.position, signal);
      }
      return true;
    }
    return false;
  }
  bot.dig = routeDig;
  bot.pathfinder.handlesDigTool = handlesDigTool;
  bot.pathfinder.scaffoldItems = forestPlacementItems;

  const busy = () => Boolean(task || queue.length || pending);
  function taskSummary(entry) {
    if (!entry) return null;
    return {
      id: entry.id,
      kind: entry.kind,
      tunnel: Boolean(entry.tunnel),
      names: entry.names,
      radius: entry.radius,
      count: entry.count || 0,
      minY: entry.minY,
      maxY: entry.maxY,
      item: entry.item,
      crop: entry.crop,
      replant: entry.replant,
      tilled: entry.tilled || 0,
      planted: entry.planted || 0,
      harvested: entry.harvested || 0,
      area: entry.area,
      mined: entry.mined,
      collected: entry.collected,
      deposited: entry.deposited,
      delivered: entry.delivered || 0,
      missedDrops: entry.missedDrops || 0,
    };
  }
  function status() {
    if (!task) return `Добыча: ожидание; очередь ${queue.length}`;
    return (
      `#${task.id} ${task.kind}: ${LABELS[machine.activeState?.stateName] || desired}; ` +
      (farming.isFarming(task)
        ? `вспахано ${task.tilled || 0}; посажено ${task.planted || 0}; урожай ${task.harvested || 0}; подобрано ${task.collected}; `
        : `блоки ${task.mined}${task.count ? `/${task.count}` : ""}; подобрано ${task.collected}; `) +
      `выгружено ${task.deposited}; очередь ${queue.length}` +
      (depositDetail ? `; ${depositDetail}` : "") +
      (site && !site.pending && site.team > 1 ? `; ботов на цели: ${site.team}` : "") +
      (pausedReason ? `; ${pausedReason}` : "")
    );
  }
  function report(force = false) {
    if (force || now() >= reportAt) {
      reportAt = now() + 1000;
      onStatus(status());
      onProgress({
        phase: pauseRequested ? "paused" : desired,
        kind: task?.kind || null,
        mined: task?.mined ?? history.at(-1)?.mined ?? 0,
        collected: task?.collected ?? history.at(-1)?.collected ?? 0,
        delivered: task?.delivered || 0,
        queued: queue.length,
        reason: pausedReason || (!task ? history.at(-1)?.reason || "" : ""),
        message: status(),
        active: taskSummary(task),
        queue: queue.map(taskSummary),
        history: [...history],
        suspended: taskSummary(deliveryContext?.task),
        selection: selectionSnapshot(),
      });
    }
  }
  function selectionSnapshot() {
    return { chest, storagePick, storageGroups: settings.storageGroups,
      storageStatus: Object.fromEntries(storageStatus), areas: Object.fromEntries(corners) };
  }
  function guard(signal = abort.signal) {
    if (signal.aborted || disposed || !task) throw new Interrupted();
    if (bot.health <= 0 || bot.isAlive === false) throw new WorkError("Бот погиб");
    if (bot.health <= settings.minHealth)
      throw new WorkError(`Мало здоровья (${bot.health}); жду восстановления`, true);
    if (defense.busy || bot.launcherSurvival?.busy || bot.launcherDefendingBow)
      throw new WorkError("Еда или аварийное спасение; затем продолжу работу", true);
  }
  function wait(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new Interrupted());
      const cancel = () => {
        if (ms > 0) clearTimeout(timer); else clearImmediate(timer);
        reject(new Interrupted());
      };
      const done = () => {
        signal.removeEventListener("abort", cancel);
        resolve();
      };
      const timer = ms > 0 ? setTimeout(done, ms) : setImmediate(done);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }
  function angleDifference(target, start) {
    const difference = target - start;
    return Math.atan2(Math.sin(difference), Math.cos(difference));
  }
  async function turnCamera(targetYaw, targetPitch, steps, interval, signal) {
    const { yaw, pitch } = bot.entity;
    const turn = angleDifference(targetYaw, yaw);
    const tilt = targetPitch - pitch;
    for (let step = 1; step <= steps; step++) {
      await wait(interval, signal);
      guard(signal);
      if (!settings.smoothAim) return false;
      const t = step / steps;
      // Flash & Hogan (1985): zero velocity and acceleration at either end.
      // https://pmc.ncbi.nlm.nih.gov/articles/PMC6565116/
      const progress = t * t * t * (10 + t * (6 * t - 15));
      await bot.look(yaw + turn * progress, pitch + tilt * progress, true);
    }
    return true;
  }
  async function aimAtBlock(block, face, signal) {
    if (!settings.smoothAim || typeof bot.look !== "function") return;
    guard(signal);
    const { position, yaw, pitch, eyeHeight } = bot.entity;
    if (![yaw, pitch].every(Number.isFinite)) return;
    const point = block.position.offset(
      0.5 + (face?.x ?? 0) * 0.5,
      0.5 + (face?.y ?? 0) * 0.5,
      0.5 + (face?.z ?? 0) * 0.5,
    );
    const offset = point.minus(position.offset(0, eyeHeight || 1.62, 0));
    const targetYaw = Math.atan2(-offset.x, -offset.z);
    const targetPitch = Math.atan2(offset.y, Math.hypot(offset.x, offset.z));
    const turn = angleDifference(targetYaw, yaw);
    const tilt = targetPitch - pitch;
    const angle = Math.max(Math.abs(turn), Math.abs(tilt));
    if (angle < Math.PI / 90) return;
    const duration = Math.max(80, 720 * (angle / Math.PI) * 100 / settings.smoothAimSpeed);
    const steps = Math.max(3, Math.ceil(duration / 40));
    const interval = duration / steps;
    if (angle < Math.PI / 12 || steps < 6) {
      await turnCamera(targetYaw, targetPitch, steps, interval, signal);
      return;
    }
    // Mouse pointing uses a rapid initial movement and terminal corrections.
    // Leave a small undershoot and correct it from the camera's actual angle.
    // https://pubmed.ncbi.nlm.nih.gov/11345495/
    const correctionSteps = Math.round(steps / 4);
    const shortfall = Math.min(0.08, (Math.PI / 90) / angle);
    const approachYaw = yaw + turn * (1 - shortfall);
    const approachPitch = pitch + tilt * (1 - shortfall);
    if (await turnCamera(approachYaw, approachPitch, steps - correctionSteps, interval, signal))
      await turnCamera(targetYaw, targetPitch, correctionSteps, interval, signal);
  }
  async function digWithAim(block, face, signal, digBlock = originalDig) {
    await aimAtBlock(block, face, signal);
    guard(signal);
    if (settings.smoothAim && bot.blockAt(block.position)?.type !== block.type)
      throw new Error("Блок изменился во время наведения");
    return digBlock(block, true, face);
  }
  async function operation(
    factory,
    signal,
    timeout = settings.operationTimeoutMs,
    detach = false,
    recoverable = false,
    progress = null,
  ) {
    guard(signal);
    let timer, cancel;
    const original = Promise.resolve().then(() => {
      guard(signal);
      return factory();
    });
    const limit = new Promise((_, reject) => {
      cancel = () => reject(new Interrupted());
      signal.addEventListener("abort", cancel, { once: true });
      let deadline = now() + timeout;
      timer = setInterval(
        () => {
          const allowance = progress?.();
          if (allowance) deadline = now() + allowance;
          if (now() >= deadline)
            reject(
              recoverable
                ? new NavigationError("timeout", "Не удалось подойти к цели за отведённое время")
                : new WorkError("Операция заняла слишком много времени"),
            );
        },
        Math.min(200, timeout),
      );
    });
    try {
      const result = await Promise.race([original, limit]);
      guard(signal);
      return result;
    } catch (error) {
      // Retire a late container opened after cancellation, without touching a
      // window subsequently opened by another controller.
      void original
        .then((result) => {
          if (result?.close && (signal.aborted || error instanceof WorkError)) result.close();
        })
        .catch(() => {});
      if (error instanceof WorkError) requestPause(error.message, error.resumeOnRecovery);
      else if (recoverable && !signal.aborted) await halt();
      // Equipment/dig/path operations must settle before a later job can take
      // inventory/control ownership. Container opening is event-based and may
      // never resolve after disconnect; its late window is closed above.
      if (!detach) await original.catch(() => {});
      throw error;
    } finally {
      clearInterval(timer);
      signal.removeEventListener("abort", cancel);
    }
  }
  async function navigateOnce(goal, signal, timeout, allowMiningPrefix = false) {
    // Progress means reaching a new cell (or digging), not any motion: a bot
    // shuffling against a ledge or re-centring on an edge must time out.
    const visits = new Set();
    const digs = new Set();
    let cell = "";
    let completed = false;
    const dug = () => { completed = true; };
    const entered = () => {
      const current = plan.key(bot.entity.position.floored());
      if (current === cell) return false;
      cell = current;
      if (visits.has(current)) return false;
      visits.add(current);
      return true;
    };
    entered();
    // No route starts on a chest lid: step down to real footing first.
    if (bot.entity.onGround && !bot.pathfinder.isPathing) await leaveContainerTop(bot, { signal });
    guard(signal);
    bot.on("diggingCompleted", dug);
    try {
      return await operation(
        () => bot.pathfinder.goto(goal, { allowMiningPrefix }),
        signal,
        Math.min(timeout, settings.operationTimeoutMs),
        false,
        true,
        () => {
          if (bot.launcherTraffic?.waiting) return timeout;
          if (entered() || completed) { completed = false; return timeout; }
          const block = bot.targetDigBlock;
          const digKey = block && `${plan.key(block.position)}:${block.type}`;
          if (block && !digs.has(digKey)) {
            digs.add(digKey);
            const time = bot.digTime?.(block) ?? tool.getDigTime(block, bot.heldItem);
            return Math.max(timeout, (Number.isFinite(time) ? time : 0) + 5000);
          }
          return 0;
        },
      );
    } finally { bot.off("diggingCompleted", dug); }
  }
  function travelMoveOptions() {
    const base = movementSettings || bot.pathfinder.defaultMoveSettings;
    return {
      canDig: Boolean(base.canDig),
      canPlace: base.canPlace ?? true,
      allow1by1towers: base.allow1by1towers ?? true,
      maxDropDown: base.maxDropDown ?? 3,
      allowWaterDrop: base.allowWaterDrop ?? false,
      allowBucketWaterDrop: base.allowBucketWaterDrop ?? false,
    };
  }
  // `toward` names the destination for the stuck recovery: when the route
  // search or the walk fails, the bot opens the way ahead once and retries.
  async function navigate(goal, signal, timeout = settings.moveTimeoutMs, toward = null) {
    const unstick = async (error) => {
      guard(signal);
      if (!(error instanceof NavigationError) || !toward) return false;
      const point = typeof toward === "function" ? toward() : toward;
      if (!(await clearWayToward(point, signal))) return false;
      onStatus("Застрял: расчистил проход перед собой и продолжаю");
      guard(signal);
      return true;
    };
    if (!travelRouting()) {
      try {
        return await navigateOnce(goal, signal, timeout, Boolean(task?.routeDig));
      } catch (error) {
        guard(signal);
        // A stale approach or a corner recovery is not proof that terrain
        // needs removing. Replan from the stopped position on foot first.
        if (error instanceof NavigationError && toward && task?.routeDig) {
          const phaseSettings = { ...bot.pathfinder.defaultMoveSettings };
          try {
            bot.pathfinder.setMoveOptions?.({ canDig: false, canPlace: false });
            return await navigateOnce(goal, signal, timeout);
          } catch (walkingError) {
            guard(signal);
            if (!(walkingError instanceof NavigationError)) throw walkingError;
          } finally {
            if (!signal.aborted) bot.pathfinder.setMoveOptions?.(phaseSettings);
          }
        }
        if (!(await unstick(error))) throw error;
        return await navigateOnce(goal, signal, timeout, Boolean(task?.routeDig));
      }
    }
    const phaseSettings = { ...bot.pathfinder.defaultMoveSettings };
    try {
      try {
        return await navigateOnce(goal, signal, timeout);
      } catch (error) {
        guard(signal);
        if (!(error instanceof NavigationError)) throw error;
        // The failed operation has stopped before this one bounded retry.
        // Task guards and break exclusions still validate any route excavation.
        onStatus("Путь прервался; строю маршрут заново из текущей позиции");
        guard(signal);
        bot.pathfinder.setMoveOptions?.({ canDig: true, canPlace: true, allow1by1towers: true });
        try {
          return await navigateOnce(goal, signal, timeout);
        } catch (failure) {
          if (!(await unstick(failure))) throw failure;
          return await navigateOnce(goal, signal, timeout);
        }
      }
    } finally {
      if (!signal.aborted) bot.pathfinder.setMoveOptions?.(phaseSettings);
    }
  }
  // A trunk can hide the center of its lower log while the side is exposed.
  // Test the same face we will actually aim at instead of requiring a center ray.
  function visibleFace(block, feet = bot.entity.position, leafPath = null) {
    if (!block) return null;
    if (forestVine(block)) return visibleVine(block, feet)?.face || null;
    if (!bot.world?.raycast)
      return bot.canDigBlock(block) && bot.canSeeBlock?.(block) !== false ? "raycast" : null;
    const eye = feet.offset(0, bot.entity.eyeHeight || 1.62, 0);
    const center = block.position.offset(0.5, 0.5, 0.5);
    if (eye.distanceTo(center) > settings.digReach + 0.5) return null;
    for (const axis of ["y", "x", "z"]) {
      const sign = Math.sign(eye[axis] - center[axis]);
      if (Math.abs(eye[axis] - center[axis]) < 0.5) continue;
      const face = new Vec3(0, 0, 0);
      face[axis] = sign;
      // End just inside the face so floating-point boundary hits are stable.
      const aim = center.plus(face.scaled(0.499));
      const distance = eye.distanceTo(aim);
      if (distance > settings.digReach) continue;
      const leaves = leafPath && [];
      const hit = bot.world.raycast(eye, aim.minus(eye).normalize(), distance + 0.01,
        leafPath && ((obstruction, ray) => {
          if (!ray.intersect(obstruction.shapes, obstruction.position)) return false;
          if (!plan.isLeaves(obstruction.name) || obstruction.position.equals(block.position) ||
              routeBreakReason(obstruction) || crewProtected(obstruction)) return true;
          leaves.push(obstruction);
          return false;
        }));
      if (hit?.position.equals(block.position)) {
        leafPath?.push(...leaves);
        return face;
      }
    }
    return null;
  }
  function visibleVine(block, feet = bot.entity.position) {
    const eye = feet.offset(0, bot.entity.eyeHeight || 1.62, 0);
    const properties = block.getProperties?.() || {};
    // Vines have no collision box. Aim inside their thin selection surface
    // and raycast all the way there to check for an intervening solid.
    const sides = Object.keys(VINE_SIDES).filter(side => properties[side] === true || properties[side] === "true");
    const center = block.position.offset(0.5, 0.5, 0.5);
    const spots = sides.length ? sides.map(side => {
      const normal = new Vec3(...VINE_SIDES[side]);
      return { point: center.plus(normal.scaled(0.47)), face: normal.scaled(-1) };
    }) : [{ point: center, face: new Vec3(0, 1, 0) }];
    return spots.find(({ point }) => {
      const delta = point.minus(eye), distance = delta.norm();
      if (distance > settings.digReach) return false;
      const hit = distance && bot.world?.raycast?.(eye, delta.scaled(1 / distance), distance);
      return !hit || hit.position.equals(block.position);
    });
  }
  function safeForestVine(block) {
    return forestVine(block) && task.kind === "forest" && task.routeDig && (task.forestSpiral ? safeSpiralBlock(block) :
      plan.insideTask(task, block.position) && !crewProtected(block) && !plan.safetyReason(bot, block));
  }
  function vineHasLanding() {
    const { x, y, z } = bot.entity.position;
    const columns = [];
    for (const bx of new Set([Math.floor(x - 0.29), Math.floor(x + 0.29)]))
      for (const bz of new Set([Math.floor(z - 0.29), Math.floor(z + 0.29)])) columns.push(new Vec3(bx, 0, bz));
    const limit = Math.max(1, Math.min(3, movementSettings?.maxDropDown ?? 2));
    for (let floorY = Math.floor(y) - 1; y - floorY - 1 <= limit; floorY--) {
      const layer = columns.map(pos => bot.blockAt(pos.offset(0, floorY, 0)));
      if (layer.some(block => !fullSupport(block) && !openSpiralCell(block) && !safeForestVine(block))) return false;
      if (layer.some(fullSupport)) return true;
    }
    return false;
  }
  async function cutForestVine(block, signal) {
    const pos = block.position;
    const check = () => {
      const live = bot.blockAt(pos);
      if (!forestVine(live)) return null;
      const attached = forestVine(bot.blockAt(bot.entity.position));
      const aim = safeForestVine(live) && bot.canDigBlock(live) && visibleVine(live);
      if (!aim || (!bot.entity.onGround && !(attached && vineHasLanding())))
        throw new NavigationError("noPath", "Не удалось безопасно срезать лиану");
      return { live, ...aim };
    };
    await operation(async () => {
      const view = check();
      if (!view) return;
      await bot.lookAt(view.point, true);
      guard(signal);
      const current = check();
      if (current) await originalDig(current.live, "ignore", current.face);
    }, signal, Math.max(settings.operationTimeoutMs, tool.getDigTime(block, bot.heldItem) + 5000));
    await confirmBlockRemoved(block, signal);
  }
  async function releaseForestVine(signal) {
    if (task.kind !== "forest" || !task.routeDig) return false;
    const vine = bot.blockAt(bot.entity.position);
    if (!safeForestVine(vine) || (!bot.entity.onGround && !vineHasLanding())) return false;
    bot.clearControlStates?.();
    await cutForestVine(vine, signal);
    return true;
  }
  function miningGoal(block) {
    const goal = goals.GoalLookAt.fromBlock(bot.pathfinder.world, block, settings.digReach);
    if (bot.world?.raycast) {
      goal.isEnd = (node) =>
        Boolean(visibleFace(block, node.exitPos || new Vec3(node.x + 0.5, node.y, node.z + 0.5)));
      // Digging will look directly at the selected face; no extra look step.
      goal.onFinish = async () => {};
    }
    return goal;
  }
  async function collectForestMaterials(signal) {
    if (!task.scaffold || !task.forestWood?.size) return false;
    await awaitDrops(signal);
    const feet = bot.entity.position;
    const wood = drops().filter(entity => forestMaterial(entity.getDroppedItem()) &&
      entity.position.distanceTo(feet) <= 12 && entity.position.y <= feet.y + 1.5 &&
      (!task.scaffolds.size || entity.position.y >= feet.y - 2));
    if (!wood.length) return false;
    task.forestSupplyDrops = new Set(wood.map(entity => entity.id));
    pickupOnly = false;
    desired = "pickup";
    return true;
  }
  async function returnForForestMaterials(signal) {
    if (!task.scaffolds.size || task.forestResupplyAt === task.mined) return false;
    const feet = bot.entity.position;
    if (!drops().some(entity => forestMaterial(entity.getDroppedItem()) &&
        entity.position.y < feet.y - 2 && entity.position.xzDistanceTo(feet) <= 12)) return false;
    await leaveForestHeight(signal);
    task.forestResupplyAt = task.mined;
    if (!await collectForestMaterials(signal)) desired = "scan";
    return true;
  }
  async function buildTrunkAccess(block, canReach, signal, timeout) {
    if (!task.scaffold || !bot.entity.onGround || belongsToWideTrunk(block)) return false;
    const stock = forestScaffoldItems(bot.inventory.items()).reduce((total, item) => total + item.count, 0);
    if (!stock) return false;
    const feet = bot.entity.position.floored();
    const target = block.position;
    const underLog = new Vec3(target.x, feet.y, target.z);
    const air = pos => plan.AIR.has(bot.blockAt(pos)?.name);
    const passable = pos => air(pos) || (task.routeDig && plan.isLeaves(bot.blockAt(pos)?.name));
    const headroom = pos => passable(pos) && passable(pos.offset(0, 1, 0));
    const placeable = pos => air(pos) && plan.insideTask(task, pos) && !protectsStoragePlacement(pos);
    const routes = [];
    const bases = feet.equals(underLog) || feet.xzDistanceTo(underLog) > settings.digReach ? [feet] : [feet, underLog];
    for (const base of bases) {
      const floor = bot.blockAt(base.offset(0, -1, 0));
      if (!fullSupport(floor) || plan.isLeaves(floor.name)) continue;
      const column = [];
      const maxY = Math.max(feet.y, target.y);
      for (let y = base.y; y <= maxY && column.length <= stock; y++) {
        const top = base.offset(0, y - base.y, 0);
        if (!headroom(top)) break;
        if (y >= target.y - settings.digReach - (bot.entity.eyeHeight || 1.62)) {
          // At each useful height, try the tower itself or a short cardinal
          // bridge from its top toward a stance with a reachable log face.
          const addRoute = (candidate, supports) => {
            if (!supports.size || supports.size > stock || !headroom(candidate) ||
                !canReach(candidate.offset(0.5, 0, 0.5))) return false;
            routes.push({ stand: candidate.clone(), placements: new Set(supports),
              cost: supports.size * 2 + base.distanceTo(feet) + candidate.xzDistanceTo(top) });
            return true;
          };
          for (const axes of [["x", "z"], ["z", "x"]]) {
            const stand = top.clone();
            const placements = new Set(column);
            bridge:
            for (const axis of axes) {
              while (true) {
                if (!headroom(stand) || placements.size > stock) break bridge;
                if (addRoute(stand, placements)) break bridge;
                if (stand[axis] === target[axis]) break;
                stand[axis] += Math.sign(target[axis] - stand[axis]);
                const support = stand.offset(0, -1, 0);
                const existing = bot.blockAt(support);
                if (placeable(support)) placements.add(plan.key(support));
                else if (!fullSupport(existing) || plan.isLeaves(existing.name)) break bridge;
              }
            }
          }
          // While standing on a stump, a temporary ledge is viable only
          // if there is a one-block landing below it for cleanup.
          if (top.equals(feet) && floor.position.equals(target)) for (const [dx, dz] of CARDINAL) {
            const side = feet.offset(dx, 0, dz);
            const support = side.offset(0, -1, 0);
            if (placeable(support) && fullSupport(bot.blockAt(side.offset(0, -2, 0))))
              addRoute(side, new Set([plan.key(support)]));
          }
        }
        if (!placeable(top)) break;
        column.push(plan.key(top));
      }
    }
    const movement = { ...bot.pathfinder.defaultMoveSettings };
    const tried = new Set();
    forestPlacing = true;
    try {
      for (const { stand, placements } of routes.sort((a, b) => a.cost - b.cost)) {
        const key = plan.key(stand);
        if (tried.has(key)) continue;
        if (tried.size >= 3) break;
        tried.add(key);
        try {
          bot.pathfinder.setMoveOptions?.({ canPlace: true, allow1by1towers: true, allowDiagonalBridging: false,
            exclusionAreasPlace: [...(movement.exclusionAreasPlace || []),
              ({ position }) => placements.has(plan.key(position)) ? 0 : Infinity] });
          await navigateOnce(goals.GoalBlock.fromVec(stand), signal, timeout, task.routeDig);
          if (canReach(bot.entity.position)) return true;
        } catch (error) {
          guard(signal);
          if (!(error instanceof NavigationError)) throw error;
          // A partially built path is useful for the next target or cleanup.
          if ([...placements].some(pos => task.scaffolds.has(pos))) return false;
        }
      }
      return false;
    } finally {
      forestPlacing = false;
      if (!signal.aborted) bot.pathfinder.setMoveOptions?.(movement);
    }
  }
  async function approachTrunk(block, signal) {
    if (await releaseForestVine(signal))
      await waitForMiningGround(bot, () => { guard(signal); return false; });
    const position = block.position;
    const startY = Math.floor(bot.entity.position.y);
    // A log can be chopped from several blocks below its crown. Aim the
    // search at that height so it doesn't climb onto the leaves to reach it.
    const lowY = Math.max(Math.min(startY, position.y), position.y - Math.floor(settings.digReach));
    const goal = new goals.GoalNear(position.x + 0.5, lowY, position.z + 0.5, 0);
    const canReach = (feet) => {
      if (feet.y > Math.max(startY, position.y + 1)) return false;
      if (plan.supportBlock(bot, block, feet) || forestVine(bot.blockAt(feet))) return false;
      const leaves = task.routeDig ? [] : null;
      return Boolean(visibleFace(block, feet, leaves)) && !leaves?.some((leaf) => plan.supportBlock(bot, leaf, feet));
    };
    goal.isEnd = (node) => {
      const feet = node.exitPos || new Vec3(node.x + 0.5, node.y, node.z + 0.5);
      const floor = bot.blockAt(feet.offset(0, -0.05, 0));
      return !plan.isLeaves(floor?.name) && canReach(feet);
    };
    const timeout = Math.min(settings.moveTimeoutMs, FOREST_STALL_MS);
    const high = position.y - startY >= Math.floor(settings.digReach + (bot.entity.eyeHeight || 1.62));
    const alreadyInReach = canReach(bot.entity.position);
    if (!alreadyInReach && high &&
        !bot.inventory.items().some(forestMaterial) && await collectForestMaterials(signal)) return false;
    if (!alreadyInReach && !(high && await buildTrunkAccess(block, canReach, signal, timeout))) {
      const movement = { ...bot.pathfinder.defaultMoveSettings };
      try {
        bot.pathfinder.setMoveOptions?.({ canPlace: false });
        await navigateOnce(goal, signal, timeout, task.routeDig);
      } catch (error) {
        guard(signal);
        if (!(error instanceof NavigationError)) throw error;
        let failure = error;
        if (await releaseForestVine(signal) || await clearWayToward(position, signal)) {
          try { await navigateOnce(goal, signal, timeout, task.routeDig); }
          catch (retry) {
            guard(signal);
            if (!(retry instanceof NavigationError)) throw retry;
            failure = retry;
          }
        }
        if (!canReach(bot.entity.position)) {
          bot.pathfinder.setMoveOptions?.(movement);
          if (await collectForestMaterials(signal)) return false;
          if (!await buildTrunkAccess(block, canReach, signal, timeout)) throw failure;
        }
      } finally {
        if (!signal.aborted) bot.pathfinder.setMoveOptions?.(movement);
      }
    }
    if (!allowed(bot.blockAt(position))) return true;
    // Clear only foliage intersecting a reachable face, checking the live
    // world again after each dig. The last ray is the one used for mining.
    for (let attempt = 0; attempt < Math.ceil(settings.digReach) && !visibleFace(block); attempt++) {
      const leaves = [];
      if (!task.routeDig || !visibleFace(block, bot.entity.position, leaves) || !leaves.length) break;
      const leaf = leaves[0];
      if (task.count && task.mined >= task.count) return true;
      await operation(() => routeDig(leaf, true, visibleFace(leaf) || "raycast"), signal,
        Math.max(settings.operationTimeoutMs, tool.getDigTime(leaf, bot.heldItem) + 5000));
      if (bot.blockAt(leaf.position)?.type === leaf.type) break;
    }
    if (!visibleFace(block) || plan.supportBlock(bot, block))
      throw new NavigationError("noPath", "Не удалось открыть доступную грань ствола");
    return true;
  }
  async function lightPassage(signal) {
    guard(signal);
    if (!settings.placeTorches || !bot.placeBlock || !bot.entity.onGround) return;
    const item = bot.inventory.items().find((value) => value.name === "torch" && value.count > 0);
    if (!item) return;
    const foot = bot.entity.position.floored();
    if (torchAttempt?.equals(foot)) return;
    for (const [key, site] of torchSites) {
      if (!/^(wall_)?torch$/.test(bot.blockAt(site.position)?.name || "")) torchSites.delete(key);
      else if (site.feet.distanceTo(foot) < settings.torchInterval) return;
    }
    const ids = ["torch", "wall_torch"].map((name) => bot.registry.blocksByName[name]?.id).filter(Number.isInteger);
    if (ids.length && bot.findBlocks?.({ point: foot, matching: ids,
      maxDistance: Math.max(1, settings.torchInterval - 2), count: 1 }).length) return;
    torchAttempt = foot.clone();
    const route = bot.pathfinder.currentPath?.slice(bot.pathfinder.currentIndex || 0) || [];
    const scheduled = (pos) => route.some((move) => move.toBreak.some((entry) => entry.vec.equals(pos)));
    const choices = [];
    for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const direction = new Vec3(x, 0, z);
      for (let distance = 1; distance <= 3; distance++) {
        const wall = bot.blockAt(foot.offset(x * distance, 1, z * distance));
        if (!wall) break;
        if (plan.AIR.has(wall.name)) continue;
        const destination = wall.position.minus(direction);
        const space = bot.blockAt(destination);
        if (wall.boundingBox === "block" && !plan.PROTECTED.test(wall.name) &&
            !plan.FLUIDS.has(wall.name) && !wall.getProperties?.().waterlogged &&
            plan.AIR.has(space?.name) && plan.insideTask(task, destination) &&
            (!task.area || !plan.insideTask(task, wall.position)) &&
            !scheduled(destination) && !scheduled(wall.position) && visibleFace(wall))
          choices.push({ wall, face: direction.scaled(-1), destination });
        break;
      }
    }
    const choice = choices[0];
    if (!choice) return;
    const previous = bot.heldItem;
    try {
      await operation(() => bot.equip(item, "hand"), signal);
      guard(signal);
      if (!plan.AIR.has(bot.blockAt(choice.destination)?.name)) return;
      await operation(async () => {
        await aimAtBlock(choice.wall, choice.face, signal);
        guard(signal);
        if (!plan.AIR.has(bot.blockAt(choice.destination)?.name)) return;
        if (bot._placeBlockWithOptions) {
          await bot._placeBlockWithOptions(choice.wall, choice.face, { forceLook: true, swingArm: "right" });
        } else {
          await bot.placeBlock(choice.wall, choice.face);
        }
      }, signal, Math.max(settings.operationTimeoutMs, 6500));
      if (/^(wall_)?torch$/.test(bot.blockAt(choice.destination)?.name || ""))
        torchSites.set(plan.key(choice.destination), { position: choice.destination, feet: foot });
    } catch (error) {
      if (error instanceof Interrupted || error instanceof WorkError) throw error;
      onStatus(`Факел не установлен: ${error.message}; продолжаю добычу`);
    } finally {
      if (!signal.aborted) {
        const items = bot.inventory.items();
        const held = previous && (items.find((value) => value === previous) ||
          items.find((value) => value.type === previous.type && value.slot === previous.slot) ||
          items.find((value) => value.type === previous.type));
        await operation(() => held ? bot.equip(held, "hand") : bot.unequip("hand"), signal);
      }
    }
  }
  function nearbyTargets() {
    return (task.candidates || []).map((pos) => bot.blockAt(pos)).filter(allowed);
  }
  function forestSiteIncludes(position) {
    if (!crewEnabled()) return true;
    const spiral = task.forestSpiral;
    if (spiral?.reserved && (spiral.logs.has(plan.key(position)) || spiralContains(spiral, position) ||
        spiral.entryClearance?.some(pos => pos.equals(position)))) return true;
    return site?.key === crewTools.siteKey(crewTools.layoutFor(task), crewTools.dimensionOf(bot), position);
  }
  function spiralContains(spiral, position) {
    return position.y >= spiral.origin.y && position.y <= spiral.origin.y + spiral.height + 2 &&
      spiral.corners.some(pos => pos.x === position.x && pos.z === position.z) &&
      (!task.area || plan.insideTask(task, position));
  }
  function withinSpiralWork(spiral, block) {
    return (block.name === spiral.name || forestFoliage(block.name)) && spiralContains(spiral, block.position) ||
      (!task.area && block.name === spiral.name && spiral.logs.has(plan.key(block.position)));
  }
  function belongsToWideTrunk(block) {
    const tree = task.forestWide;
    if (tree?.name === block.name && block.position.y >= tree.origin.y &&
        tree.corners.some(pos => pos.x === block.position.x && pos.z === block.position.z)) return true;
    if (!WIDE_TRUNKS.has(block.name)) return false;
    return CORNERS.some(([dx, dz]) => [-1, 0].some(dy => {
      const origin = block.position.offset(-dx, dy, -dz);
      return CORNERS.every(([x, z]) => [0, 1].every(y => verticalTrunkLog(origin.offset(x, y, z), block.name)));
    }));
  }
  function verticalTrunkLog(pos, name) {
    const block = bot.blockAt(pos);
    return block?.name === name && (block.getProperties?.().axis ?? "y") === "y" &&
      !forestSupport(block) && !sharedForestSupports.has(plan.key(pos));
  }
  function focusTrunk(block) {
    // Keep connected logs even after the lower part has been removed. Crew
    // workers can look past their scan batch within their leased column.
    const positions = [block.position];
    const trunk = new Set([plan.key(block.position)]);
    const limit = Math.max(512, settings.scanLimit * 4);
    const include = (next) => {
      const key = plan.key(next);
      if (positions.length >= limit || trunk.has(key) || !forestSiteIncludes(next) || !plan.insideTask(task, next)) return;
      const log = bot.blockAt(next);
      if (log?.name !== block.name || forestSupport(log)) return;
      trunk.add(key);
      positions.push(next);
    };
    for (let index = 0; index < positions.length && positions.length < limit; index++) {
      const pos = positions[index];
      for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++)
        include(pos.offset(x, y, z));
      // A previous trip can have left several gaps in the same column.
      for (const dy of [-1, 1]) for (let gap = 1; gap <= 3; gap++) {
        const name = bot.blockAt(pos.offset(0, dy * gap, 0))?.name;
        if (!plan.AIR.has(name) && !forestFoliage(name)) break;
        include(pos.offset(0, dy * (gap + 1), 0));
      }
    }
    task.forestTrunk = positions;
    if (WIDE_TRUNKS.has(block.name)) focusWideTrunk(positions, block.name);
  }
  function focusWideTrunk(positions, name) {
    const trunkLog = pos => verticalTrunkLog(pos, name);
    const rooted = pos => trunkLog(pos) && spiralGround(bot.blockAt(pos.offset(0, -1, 0)));
    const bases = new Map(positions.filter(rooted).map(pos => [plan.key(pos), pos]));
    if (!bases.size) {
      // The closest column can already be missing its root, with the intact
      // corners across a crew-cell boundary. Read those adjacent columns too.
      for (const pos of positions.slice(0, 32)) for (let dy = 0; dy >= -3; dy--)
        for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
          const base = pos.offset(dx, dy, dz);
          if (rooted(base)) bases.set(plan.key(base), base);
        }
    }
    for (const base of bases.values()) for (const [dx, dz] of CORNERS) {
      const origin = base.offset(-dx, 0, -dz);
      const corners = CORNERS.map(([x, z]) => origin.offset(x, 0, z));
      const soils = corners.map(pos => pos.offset(0, -1, 0));
      // The bottom can already be partly chopped. The next complete layer
      // identifies the footprint, while the entry still needs an intact step.
      const partialBase = corners.every(pos => trunkLog(pos) || plan.AIR.has(bot.blockAt(pos)?.name)) &&
        corners.every(pos => trunkLog(pos.offset(0, 1, 0)));
      if ((!corners.every(trunkLog) && !partialBase) || !soils.every(pos => spiralGround(bot.blockAt(pos)))) continue;
      const logs = new Map(positions.map(pos => [plan.key(pos), pos]));
      for (const corner of corners) {
        if (trunkLog(corner)) logs.set(plan.key(corner), corner);
        for (let pos = corner.offset(0, 1, 0); bot.blockAt(pos)?.name === name; pos = pos.offset(0, 1, 0))
          logs.set(plan.key(pos), pos);
      }
      const sapling = saplingFor(bot.registry, name);
      if (task.replantSaplings && sapling && corners.every(pos => plan.insideTask(task, pos)) &&
          soils.every(pos => SAPLING_SOIL.has(bot.blockAt(pos)?.name))) {
        task.saplings ||= new Map();
        task.largeTreeSoils ||= new Set();
        for (const soil of soils) {
          task.saplings.delete(plan.key(soil));
          task.largeTreeSoils.add(plan.key(soil));
        }
        task.saplings.set(plan.key(soils[0]), { soils, sapling, trunk: [...logs.values()], log: name });
      }
      let height = 1;
      while (corners.every(pos => trunkLog(pos.offset(0, height, 0)))) height++;
      if (height < 2) continue;
      task.forestWide = { name, origin, corners };
      if (!bot.world?.raycast || !bot.setControlState || !bot.lookAt || (crewEnabled() && logs.size > 256)) return;
      // A radial forest job selects the tree at its roots. Keep the entire
      // 2×2 trunk in scope once its base is selected, including a tall crown.
      // A marked cuboid has an explicit ceiling and remains a hard boundary.
      if (!corners.every(pos => plan.insideTask(task, pos))) return;
      const remaining = task.count ? task.count - task.mined : Infinity;
      let planned = 0, cost = 0, plannedCost = 0;
      // A shortened ascent leaves a two-block-high room at its top so the
      // bot can still move to the centre and dismantle the lower steps.
      for (let dy = 0; dy <= height + 1; dy++) {
        const layer = corners.map(pos => bot.blockAt(pos.offset(0, dy, 0)));
        const cuts = layer.filter(block => block?.name === name || (task.routeDig && forestFoliage(block?.name)));
        if (layer.some(block => !block || (!openSpiralCell(block) && !cuts.includes(block))) ||
            cuts.some(block => (task.area && !plan.insideTask(task, block.position)) || plan.safetyReason(bot, block))) break;
        cost += cuts.filter(block => block.name === name || (task.leaves && plan.isLeaves(block.name))).length;
        if (cost > remaining) break;
        if (dy >= 2) {
          planned = dy - 1;
          plannedCost = cost;
        }
      }
      if (!planned) return;
      const entries = corners.flatMap((corner, index) => {
        if (!trunkLog(corner)) return [];
        const [x, z] = CORNERS[index];
        return [corner.offset(x * 2 - 1, 0, 0), corner.offset(0, 0, z * 2 - 1)]
          .flatMap(foot => [foot, foot.offset(0, 1, 0)])
          .flatMap(foot => {
            if (!spiralGround(bot.blockAt(foot.offset(0, -1, 0)))) return [];
            const headroom = [foot, foot.offset(0, 1, 0)];
            if (foot.y === origin.y) headroom.push(foot.offset(0, 2, 0));
            const clearance = headroom.filter(pos => !openSpiralCell(bot.blockAt(pos)));
            if (!clearance.every(pos => task.routeDig && plan.insideTask(task, pos) &&
                forestFoliage(bot.blockAt(pos)?.name) && !plan.safetyReason(bot, bot.blockAt(pos))) ||
                (task.leaves && plannedCost + clearance.filter(pos => plan.isLeaves(bot.blockAt(pos).name)).length > remaining)) return [];
            return [{ foot, index, headroom }];
          });
      }).sort((a, b) => a.foot.distanceTo(bot.entity.position) - b.foot.distanceTo(bot.entity.position));
      if (!entries.length) return;
      task.forestSpiral = { origin, corners, entries, height: planned, short: planned < height, name, logs,
        climbed: 0, descending: false };
      return;
    }
  }
  function trunkTargets() {
    return (task.forestTrunk || []).map((pos) => bot.blockAt(pos))
      .filter((block) => allowed(block) && plan.isWood(block.name));
  }
  function retryExposedLogs() {
    if (!task.failed.size) return;
    for (const position of task.forestTrunk || []) {
      const key = plan.key(position);
      if (!task.failed.has(key)) continue;
      const log = bot.blockAt(position);
      if (log && plan.isWood(log.name) && !forestSupport(log) && !plan.safetyReason(bot, log) &&
          !plan.supportBlock(bot, log) && visibleFace(log)) task.failed.delete(key);
    }
  }
  function lowestLogs(candidates) {
    const lowest = new Map();
    for (const block of candidates) {
      if (!plan.isWood(block.name)) continue;
      const { x, y, z } = block.position;
      const column = `${x},${z}`;
      lowest.set(column, Math.min(y, lowest.get(column) ?? y));
    }
    return candidates.filter(({ name, position: { x, y, z } }) =>
      !plan.isWood(name) || y === lowest.get(`${x},${z}`));
  }
  // Keep the connected ore component, including cells already mined away:
  // removing its middle must not make the remaining half look like a new vein.
  function extendVein(candidates) {
    if (!task.mineVein) return;
    const known = new Map([...(task.mineCandidates || []), ...candidates.map(block => block.position)]
      .map(pos => [plan.key(pos), pos]));
    const queue = [...task.mineVein.values()];
    for (let i = 0; i < queue.length; i++) {
      const pos = queue[i];
      for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++) {
        if (task.mineVein.size >= Math.max(512, settings.scanLimit * 4)) return;
        const next = pos.offset(x, y, z), key = plan.key(next);
        if (task.mineVein.has(key) || !known.has(key)) continue;
        const block = bot.blockAt(next);
        if (!allowed(block) || !plan.isOre(block.name)) continue;
        task.mineVein.set(key, next); queue.push(next);
      }
    }
  }
  function veinTargets(candidates) {
    if (!task.mineVein) return candidates;
    extendVein(candidates);
    const focused = candidates.filter(block => task.mineVein.has(plan.key(block.position)));
    if (focused.length) return focused;
    if (crewEnabled() && [...task.mineVein.values()].some(pos => allowed(bot.blockAt(pos)))) {
      // The same vein may cross an 8-block crew lease boundary. Refresh the
      // lease before choosing unrelated ore still inside the old cell.
      task.rescanAt = 0;
      return [];
    }
    task.mineVein = null;
    return candidates;
  }
  function rankTargets(candidates) {
    const reachable = new Set(
      candidates
        .filter((block) => !plan.supportBlock(bot, block) && visibleFace(block))
        .map((block) => plan.key(block.position)),
    );
    const feet = bot.entity.position;
    candidates.sort(
      (a, b) =>
        Number(plan.supportBlock(bot, a)) - Number(plan.supportBlock(bot, b)) ||
        Number(reachable.has(plan.key(b.position))) - Number(reachable.has(plan.key(a.position))) ||
        a.position.distanceTo(feet) - b.position.distanceTo(feet) ||
        (task.forestTrunk ? a.position.y - b.position.y : 0),
    );
    return candidates;
  }
  async function chooseTarget(candidates) {
    const choosingTask = task;
    candidates = veinTargets(candidates);
    candidates = rankTargets(task.kind === "forest" ? lowestLogs(candidates) : candidates);
    let chosen = candidates[0];
    if (crewEnabled() && candidates.length) {
      const reply = await crew.request("target", { dim: crewTools.dimensionOf(bot),
        positions: candidates.slice(0, 256).map(block => block.position) });
      if (task !== choosingTask || disposed) return null;
      chosen = reply?.pos ? candidates.find(block => plan.key(block.position) === plan.key(reply.pos)) : null;
    }
    if (chosen && task.kind === "mine" && !task.area && plan.isOre(chosen.name) && !task.mineVein) {
      task.mineVein = new Map([[plan.key(chosen.position), chosen.position.clone()]]);
      extendVein(candidates);
    }
    if (chosen && task.kind === "forest" && plan.isWood(chosen.name) && !task.forestTrunk) {
      focusTrunk(chosen);
      const focused = lowestLogs(trunkTargets());
      if (!crewEnabled()) chosen = rankTargets(focused)[0];
      else if (!focused.some(block => block.position.equals(chosen.position))) return chooseTarget(focused);
    }
    return chosen;
  }
  async function awaitDrops(signal) {
    // A previous drop must not end the wait for the last block's delayed
    // spawn/metadata. Wait once per batch, including blocks broken en route.
    const remaining = (task.lastDigAt ?? -Infinity) + settings.dropWaitMs - now();
    if (remaining > 0) await wait(remaining, signal);
    guard(signal);
  }
  function acquireMovement() {
    if (movementSettings || !bot.pathfinder?.setMoveOptions) return;
    movementSettings = { ...bot.pathfinder.defaultMoveSettings };
    bot.pathfinder.setMoveOptions({
      canDig: false,
      allowExcavatedDescent: false,
      excavationWidth: 0,
      excavationStairWidth: 0,
      canPlace: Boolean(task?.scaffold) || travelRouting(),
      allow1by1towers: Boolean(task?.scaffold) || travelRouting(),
      exclusionAreasBreak: [
        ...(movementSettings.exclusionAreasBreak || []),
        (block) => {
          const actual = bot.blockAt(block.position);
          if (!actual || routeBreakReason(actual) || crewProtected(actual)) return 1000000;
          if (
            !travelRouting() &&
            task.count &&
            task.mined >= task.count &&
            matchesTarget(bot.blockAt(block.position))
          )
            return 1000000;
          return 0;
        },
      ],
      exclusionAreasPlace: [
        ...(movementSettings.exclusionAreasPlace || []),
        (block) => (task && !protectsStoragePlacement(block.position) && (travelRouting() || plan.insideTask(task, block.position)) ? 0 : 1000000),
      ],
      allowWaterDrop: false,
      allowBucketWaterDrop: false,
      ...(farming.isFarming(task) ? { walkOnly: true, allowSprinting: false, allowJumpSprint: false, allowLowCeilingJumps: false } : {}),
      maxDropDown: Math.min(2, movementSettings.maxDropDown ?? 2),
    });
  }
  function restoreMovement() {
    if (movementSettings) bot.pathfinder.setMoveOptions(movementSettings);
    movementSettings = null;
  }
  async function halt() {
    bot.stopDigging?.();
    bot.clearControlStates?.();
    try {
      await bot.pathfinder?.stop();
    } finally {
      bot.clearControlStates?.();
    }
    // Finish an already issued inventory click sequence before another
    // controller can close its window and take ownership of the inventory.
    await transferTask.catch(() => {});
    closeStorageWindow();
  }
  function requestPause(reason, survival = false) {
    if (!task && !queue.length) return;
    // A bot waiting for its owner frees its site; a short survival pause keeps it.
    if (!survival) releaseSite();
    pauseRequested = true;
    pausedReason = reason;
    survivalPaused = survival;
    revision++;
    abort.abort();
    desired = "paused";
    void halt().catch((error) => onStatus(`Остановка добычи: ${error.message}`));
    if (!pending) machine.update();
    report(true);
  }
  function inventoryFull() {
    return bot.inventory.emptySlotCount() <= settings.reserveSlots;
  }
  function finish(outcome, reason = "") {
    if (!task) return;
    if (task.kind !== "deliver") releaseSite();
    const finished = {
      ...taskSummary(task),
      outcome,
      mined: task.mined,
      collected: task.collected,
      deposited: task.deposited,
      delivered: task.delivered || 0,
      reason,
    };
    history.push(finished);
    if (history.length > 20) history.shift();
    onStatus(
      `#${task.id} ${outcome}: блоки ${task.mined}; подобрано ${task.collected}${reason ? `; ${reason}` : ""}`,
    );
    task = null;
    target = null;
    lastBlock = null;
    trackedDrops.clear();
    picked.clear();
    desired = "idle";
    restoreMovement();
    if (deliveryContext) {
      const saved = deliveryContext;
      deliveryContext = null;
      task = saved.task;
      trackedDrops.clear();
      for (const [id, entity] of saved.drops) trackedDrops.set(id, entity);
      picked.clear();
      for (const [id, count] of saved.picked) picked.set(id, count);
      pauseRequested = saved.paused;
      pausedReason = saved.reason;
      if (task && !pauseRequested) acquireMovement();
      desired = pauseRequested ? "paused" : task ? "scan" : "idle";
    }
    report(true);
  }
  function dispatch() {
    if (pauseRequested) {
      desired = "paused";
      return;
    }
    if (!task && queue.length) {
      task = queue.shift();
      acquireMovement();
      target = null;
      lastBlock = null;
      trackedDrops.clear();
      picked.clear();
      task.startedAt = now();
      report(true);
    }
    if (!task) return;
    desired = task.kind === "deposit" ? "deposit" : task.kind === "deliver" ? "deliver" : "scan";
  }
  function allowed(block) {
    return (
      matchesTarget(block) &&
      !plan.safetyReason(bot, block) &&
      (task.failed.get(plan.key(block.position)) || 0) < settings.maxAttempts
    );
  }
  async function scanArea(signal) {
    const { min, max } = task.area;
    let unloaded = 0,
      remaining = 0,
      scanned = 0;
    const candidates = [];
    // Complete each layer before descending; traversal is bounded and yields
    // so stop/health events remain responsive even in a large cuboid.
    for (let y = max.y; y >= min.y; y--) {
      for (let x = min.x; x <= max.x; x++) {
        for (let z = min.z; z <= max.z; z++) {
          guard(signal);
          const block = bot.blockAt(new Vec3(x, y, z));
          if (!block) unloaded++;
          else if (matchesTarget(block)) {
            remaining++;
            if (allowed(block)) candidates.push(block);
          }
          if (++scanned % 256 === 0) await wait(bot.launcherTraffic?.workDelayMs || 0, signal);
        }
      }
      if (candidates.length) break;
    }
    candidates.sort(
      (a, b) =>
        Number(plan.supportBlock(bot, a)) - Number(plan.supportBlock(bot, b)) ||
        a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position),
    );
    return { candidates, unloaded, remaining };
  }
  function drops() {
    // Metadata can arrive after entity spawn, or before our itemDrop listener.
    // Reconcile the live entities as well as retaining already tracked loot.
    if (task.kind !== "collect")
      for (const entity of Object.values(bot.entities || {})) itemDrop(entity);
    const entities =
      task.kind === "collect" ? Object.values(bot.entities || {}) : [...trackedDrops.values()];
    return entities
      .filter(
        (entity) =>
          entity.isValid !== false &&
          !picked.has(entity.id) &&
          entity.getDroppedItem?.() &&
          (task.kind !== "collect" || plan.insideTask(task, entity.position)) &&
          (farming.isFarming(task) || !task.item || entity.getDroppedItem().name === task.item) &&
          (task.failed.get(`item:${entity.id}`) || 0) < settings.maxAttempts,
      )
      .sort(
        (a, b) =>
          a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position),
      );
  }
  function dropSupport({ position }) {
    const layer = position.offset(0, -0.5, 0);
    const cell = layer.floored();
    const solid = (point) => {
      const block = bot.blockAt(point);
      return block?.boundingBox === "block" && position.y >= block.position.y + 0.95 ? block : null;
    };
    const center = solid(cell);
    if (center) return center;
    // An item can hang over a block edge with its centre in the air cell.
    for (const dx of [-0.125, 0.125]) for (const dz of [-0.125, 0.125]) {
      const corner = layer.offset(dx, 0, dz).floored();
      if (corner.equals(cell)) continue;
      const support = solid(corner);
      if (support) return support;
    }
    return null;
  }
  function logsUnderDrops(entities) {
    const logs = new Map();
    for (const entity of entities) {
      const block = dropSupport(entity);
      if (!block || !plan.isWood(block.name) || !allowed(block)) continue;
      if (forestSiteIncludes(block.position)) logs.set(plan.key(block.position), block);
    }
    return [...logs.values()];
  }
  function leafUnderDrop(entity) {
    const leaf = dropSupport(entity);
    if (!/_leaves$/.test(leaf?.name) || routeBreakReason(leaf) || crewProtected(leaf)) return null;
    if (plan.FLUIDS.has(bot.blockAt(leaf.position.offset(0, -1, 0))?.name)) return null;
    const occupied = Object.values(bot.entities || {}).some((player) =>
      player.type === "player" && player.isValid !== false && player.position &&
      plan.supportBlock(bot, leaf, player.position));
    return occupied ? null : leaf;
  }
  async function clearDropFoliage(entity, done, signal) {
    if (!task.routeDig || !trackedDrops.has(entity.id)) return;
    // A log item may still be falling when the work phase hands over to pickup.
    for (let poll = 0; poll < 6 && !done() && entity.position.y - bot.entity.position.y > 1.5 &&
        !dropSupport(entity); poll++) await wait(50, signal);
    for (let layer = 0; layer < 4 && !done(); layer++) {
      const leaf = leafUnderDrop(entity);
      if (!leaf) return;
      if (!visibleFace(leaf)) {
        const goal = miningGoal(leaf);
        const isEnd = goal.isEnd.bind(goal);
        goal.isEnd = (node) => {
          const feet = node.exitPos || new Vec3(node.x + 0.5, node.y, node.z + 0.5);
          return !plan.supportBlock(bot, leaf, feet) && isEnd(node);
        };
        const movement = { ...bot.pathfinder.defaultMoveSettings };
        try {
          bot.pathfinder.setMoveOptions?.({ ...FOREST_WALK, canDig: false, canPlace: false });
          await navigateOnce(goal, signal, Math.min(settings.pickupTimeoutMs, FOREST_STALL_MS));
        } catch (error) {
          if (!(error instanceof NavigationError)) throw error;
          return;
        } finally {
          if (!signal.aborted) bot.pathfinder.setMoveOptions?.(movement);
        }
      }
      if (done() || !leafUnderDrop(entity)?.position.equals(leaf.position) || !bot.canDigBlock(leaf)) return;
      const face = visibleFace(leaf);
      if (!face) return;
      await selectTool(leaf, signal);
      if (bot.setControlState)
        await waitForMiningGround(bot, () => { guard(signal); return false; });
      await operation(async () => {
        await aimAtBlock(leaf, face, signal);
        guard(signal);
        if (done() || !leafUnderDrop(entity)?.position.equals(leaf.position)) return;
        trackDig(leaf);
        await originalDig(leaf, true, face);
      }, signal, Math.max(settings.operationTimeoutMs, tool.getDigTime(leaf, bot.heldItem) + 5000));
      if (bot.blockAt(leaf.position)?.type === leaf.type) return;
      // Wait for the item to land before checking for a second layer of leaves.
      for (let poll = 0; poll < 16 && !done() && !dropSupport(entity); poll++) await wait(50, signal);
    }
  }
  async function descendScaffold(signal, scaffoldTask = task) {
    const feet = bot.entity.position.floored();
    const support = bot.blockAt(feet.offset(0, -1, 0));
    const owned = support && scaffoldTask.scaffolds.get(plan.key(support.position));
    if (!owned || owned !== support.type || !bot.entity.onGround) return false;
    const landing = () => bot.blockAt(support.position.offset(0, -1, 0));
    // Remove only our own support, with an immediate solid landing one block
    // below. A natural floor, changed support, liquid or void is never used.
    const safe = () => {
      const floor = landing();
      return (task.kind === "forest" ? fullSupport(floor) : floor?.boundingBox === "block" && !plan.FLUIDS.has(floor.name)) &&
        !plan.safetyReason(bot, support) && !crewProtected(support);
    };
    if (!safe()) return false;
    await operation(() => bot.pathfinder.stop(), signal);
    bot.clearControlStates();
    await selectTool(support, signal);
    if (task.kind === "forest") {
      await harvestBlock(support, signal, () => {
        if (!safe() || !onTrunkStep(feet.offset(0.5, 0, 0.5))) throw new WorkError("Потеряна опора для спуска");
      });
      retryExposedLogs();
    } else {
      trackDig(support);
      await operation(() => digWithAim(support, visibleFace(support) || "raycast", signal), signal);
    }
    scaffoldTask.scaffolds.delete(plan.key(support.position));
    const until = now() + 3000;
    while (bot.entity.position.y > feet.y - 0.9 || !bot.entity.onGround) {
      if (now() >= until) throw new WorkError("Не удалось безопасно спуститься с опоры");
      await wait(50, signal);
    }
    return true;
  }
  async function clearForestSupports(signal) {
    if (!task.scaffolds.size) return;
    const previous = { ...bot.pathfinder.defaultMoveSettings };
    bot.pathfinder.setMoveOptions?.({ ...FOREST_WALK, walkOnly: false, canDig: false, canPlace: false, maxDropDown: 1 });
    try {
      // A bridge is removed from its tip toward the tower, leaving the
      // blocks behind the bot intact until it has walked back onto them.
      for (const [key, type] of [...task.scaffolds].reverse()) {
        guard(signal);
        const pos = new Vec3(...key.split(",").map(Number));
        const support = bot.blockAt(pos);
        if (!support) throw new WorkError(`Чанк с временной опорой ${key} не загружен`);
        if (support.type !== type) { task.scaffolds.delete(key); continue; }
        const top = pos.offset(0, 1, 0);
        if (plan.supportBlock(bot, support) && fullSupport(bot.blockAt(pos.offset(0, -1, 0)))) {
          await walkTrunkStep(top, signal);
          if (await descendScaffold(signal)) continue;
        }
        const canRemove = (feet) => !plan.supportBlock(bot, support, feet) && Boolean(visibleFace(support, feet));
        if (!canRemove(bot.entity.position)) {
          const goal = miningGoal(support);
          goal.isEnd = node => canRemove(node.exitPos || new Vec3(node.x + 0.5, node.y, node.z + 0.5));
          try {
            await navigateOnce(goal, signal, Math.min(settings.moveTimeoutMs, FOREST_STALL_MS));
          } catch (error) {
            guard(signal);
            if (!(error instanceof NavigationError)) throw error;
            if (!bot.entity.onGround || !canRemove(bot.entity.position))
              throw new WorkError(`Не удалось безопасно отойти с временной опоры ${key}`);
          }
        }
        const check = () => {
          if (!forestSupport(bot.blockAt(pos)) || !canRemove(bot.entity.position) ||
              crewProtected(support) || plan.safetyReason(bot, support))
            throw new WorkError(`Нельзя безопасно разобрать временную опору ${key}`);
        };
        check();
        await selectTool(support, signal);
        await harvestBlock(support, signal, check);
        task.scaffolds.delete(key);
        retryExposedLogs();
      }
    } finally {
      if (!signal.aborted) bot.pathfinder.setMoveOptions?.(previous);
    }
  }
  async function leaveForestHeight(signal) {
    await clearForestSupports(signal);
    const footing = task.forestFooting;
    task.forestFooting = null;
    if (!footing || bot.entity.position.y < footing.y + 2) return;
    const phaseSettings = { ...bot.pathfinder.defaultMoveSettings };
    try {
      bot.pathfinder.setMoveOptions?.({ ...FOREST_WALK, canDig: false, canPlace: false, maxDropDown: 3 });
      await navigateOnce(new goals.GoalBlock(footing.x, footing.y, footing.z), signal,
        Math.min(settings.moveTimeoutMs, FOREST_STALL_MS));
      retryExposedLogs();
    } catch (error) {
      guard(signal);
      if (!(error instanceof NavigationError)) throw error;
    } finally {
      if (!signal.aborted) bot.pathfinder.setMoveOptions?.(phaseSettings);
    }
  }
  function onTrunkStep(feet) {
    return bot.entity.onGround && Math.abs(bot.entity.position.y - feet.y) < 0.08 &&
      bot.entity.position.xzDistanceTo(feet) < 0.2;
  }
  async function walkTrunkStep(feet, signal) {
    const center = feet.offset(0.5, 0, 0.5);
    await releaseForestVine(signal);
    if (!onTrunkStep(center)) {
      const goal = goals.GoalBlock.fromVec(feet);
      const timeout = Math.min(settings.moveTimeoutMs, FOREST_STALL_MS);
      try { await navigateOnce(goal, signal, timeout); }
      catch (error) {
        guard(signal);
        if (!(error instanceof NavigationError) || !await releaseForestVine(signal)) throw error;
        await navigateOnce(goal, signal, timeout);
      }
    }
    if (!onTrunkStep(center)) throw new NavigationError("recovery", `Не удалось встать на ступень ${plan.key(feet)}`);
  }
  async function centerOnTrunk(center, signal) {
    if (onTrunkStep(center)) return;
    bot.setControlState("sneak", true);
    try {
      for (let tick = 0; tick < 30; tick++) {
        guard(signal);
        const { position, onGround, eyeHeight } = bot.entity;
        if (!onGround || Math.abs(position.y - center.y) >= 0.08) break;
        if (position.xzDistanceTo(center) < 0.1) {
          bot.setControlState("forward", false);
          await wait(100, signal);
          if (onTrunkStep(center)) return;
        }
        await bot.lookAt(center.offset(0, eyeHeight || 1.62, 0), true);
        guard(signal);
        bot.setControlState("forward", true);
        await wait(50, signal);
      }
      throw new Error("Не удалось встать в центре ствола");
    } finally {
      bot.setControlState("forward", false);
      bot.setControlState("sneak", false);
    }
  }
  function safeSpiralBlock(block, supported) {
    return !plan.safetyReason(bot, block) && !crewProtected(block) && forestSiteIncludes(block.position) &&
      (plan.insideTask(task, block.position) || withinSpiralWork(task.forestSpiral, block)) &&
      (supported ? supported() : forestVine(block) || !plan.supportBlock(bot, block));
  }
  async function digSpiralBlock(block, signal, supported = null) {
    if (forestVine(block)) return cutForestVine(block, signal);
    if (inventoryFull()) throw new InventoryFull();
    if (task.count && task.mined >= task.count) throw new Error("Количество целевых блоков уже достигнуто");
    const safe = () => {
      if (!safeSpiralBlock(block, supported))
        throw new Error(`Нельзя безопасно срубить блок ${plan.key(block.position)}`);
    };
    safe();
    await selectTool(block, signal);
    await harvestBlock(block, signal, safe);
  }
  async function clearSpiralCells(spiral, positions, signal, { required = false, foliage = required, supported = null, reserve = 0 } = {}) {
    const isStep = (pos) => spiral.steps[pos.y - spiral.origin.y]?.equals(pos);
    for (let pass = 0; pass <= positions.length + Math.ceil(settings.digReach); pass++) {
      guard(signal);
      const remaining = positions.map(pos => bot.blockAt(pos)).filter(block => !openSpiralCell(block));
      if (!remaining.length) return;
      let next = null;
      for (const block of remaining) {
        if (!block || isStep(block.position) || !safeSpiralBlock(block, supported)) continue;
        if (block.name === spiral.name || (foliage && task.routeDig && forestFoliage(block.name))) {
          if (visibleFace(block)) { next = block; break; }
          if (!foliage || !task.routeDig) continue;
          const leaves = [];
          if (visibleFace(block, bot.entity.position, leaves) && leaves.length &&
              safeSpiralBlock(leaves[0], supported) && visibleFace(leaves[0])) {
            next = leaves[0];
            break;
          }
        }
      }
      if (!next) break;
      if (!required && task.count && matchesTarget(next) && task.count - task.mined <= reserve) break;
      await digSpiralBlock(next, signal, supported);
    }
    if (required) throw new NavigationError("noPath", "Проход внутри ствола перекрыт");
  }
  async function clearEntryVines(positions, signal) {
    const timeout = Math.min(settings.moveTimeoutMs, FOREST_STALL_MS);
    if (await releaseForestVine(signal))
      await waitForMiningGround(bot, () => { guard(signal); return false; });
    for (const pos of positions) {
      const vine = bot.blockAt(pos);
      if (!forestVine(vine)) continue;
      if (!visibleVine(vine)) {
        const goal = new goals.GoalNear(pos.x + 0.5, pos.y, pos.z + 0.5, 0);
        goal.isEnd = node => {
          const feet = node.exitPos || new Vec3(node.x + 0.5, node.y, node.z + 0.5);
          return !forestVine(bot.blockAt(feet)) && Boolean(visibleVine(vine, feet));
        };
        await navigateOnce(goal, signal, timeout);
      }
      await cutForestVine(vine, signal);
    }
  }
  async function climbSpiralStep(spiral, from, step, signal) {
    if (bot.blockAt(step)?.name !== spiral.name) throw new NavigationError("noPath", "Ступень внутри ствола исчезла");
    const to = step.offset(0, 1, 0);
    const clearance = [to, to.offset(0, 1, 0)];
    if (from.y < to.y) clearance.push(from.offset(0, 2, 0));
    await clearSpiralCells(spiral, clearance, signal, { required: true });
    try {
      await walkTrunkStep(to, signal);
    } catch (error) {
      guard(signal);
      if (!(error instanceof NavigationError)) throw error;
      // A jump can graze the ceiling just above the landing even though
      // there is room to stand there. Open that cell only after a failed jump.
      await walkTrunkStep(from, signal);
      const ceiling = to.offset(0, 2, 0);
      if (from.y < to.y && (!task.count || ceiling.y <= spiral.origin.y + spiral.height + 1) &&
          !openSpiralCell(bot.blockAt(ceiling)))
        await clearSpiralCells(spiral, [ceiling], signal, { required: true });
      try { await walkTrunkStep(to, signal); }
      catch (retry) {
        guard(signal);
        if (!(retry instanceof NavigationError)) throw retry;
        throw new NavigationError("recovery", `Не удалось подняться на ступень ${plan.key(step)}. ${retry.message}`);
      }
    }
    spiral.climbed++;
  }
  async function enterSpiral(spiral, signal) {
    for (const { foot, index, headroom } of spiral.entries) {
      spiral.steps = Array.from({ length: spiral.height }, (_, i) =>
        spiral.corners[(index + i) % 4].offset(0, i, 0));
      if (!spiral.steps.every(pos => bot.blockAt(pos)?.name === spiral.name)) continue;
      try {
        spiral.entryClearance = headroom;
        await clearEntryVines(headroom, signal);
        const clearance = headroom.filter(pos => !openSpiralCell(bot.blockAt(pos)));
        const movement = { ...bot.pathfinder.defaultMoveSettings };
        if (clearance.length) bot.pathfinder.setMoveOptions?.({ canDig: true, exclusionAreasBreak: [
          ...(movement.exclusionAreasBreak || []),
          ({ position }) => clearance.some(pos => pos.equals(position)) ? 0 : Infinity,
        ] });
        try { await walkTrunkStep(foot, signal); }
        finally { if (!signal.aborted) bot.pathfinder.setMoveOptions?.(movement); }
        await climbSpiralStep(spiral, foot, spiral.steps[0], signal);
        spiral.foot = foot;
        spiral.exitHeadroom = headroom;
        onStatus("Ствол 2×2. Поднимаюсь по винтовой лестнице внутри ствола");
        return;
      } catch (error) {
        guard(signal);
        if (!(error instanceof NavigationError)) throw error;
      } finally {
        spiral.entryClearance = null;
      }
    }
    throw new NavigationError("noPath", "Нет доступного входа в ствол 2×2");
  }
  function onSpiralLevel(spiral, y) {
    const { position, onGround } = bot.entity;
    return onGround && Math.abs(position.y - y) < 0.08 &&
      position.x >= spiral.origin.x && position.x <= spiral.origin.x + 2 &&
      position.z >= spiral.origin.z && position.z <= spiral.origin.z + 2;
  }
  async function waitOnSpiralLevel(spiral, y, signal) {
    let vinesCut = 0;
    for (let tick = 0; tick < 24; tick++) {
      guard(signal);
      if (vinesCut < 3 && await releaseForestVine(signal)) { vinesCut++; continue; }
      if (onSpiralLevel(spiral, y)) return;
      if (bot.entity.onGround && bot.entity.position.y < y - 0.08) break;
      await wait(50, signal);
    }
    throw new Error(`Бот не приземлился внутри ствола на высоте ${y}`);
  }
  async function spiralTrunk(spiral, signal) {
    const phaseSettings = { ...bot.pathfinder.defaultMoveSettings };
    bot.pathfinder.setMoveOptions?.({ ...FOREST_WALK, canDig: false, canPlace: false, maxDropDown: 1 });
    try {
      if (!spiral.foot) await enterSpiral(spiral, signal);
      const { name, origin, corners, foot, steps } = spiral;
      const logAt = pos => bot.blockAt(pos)?.name === name;
      const row = y => corners.map(pos => pos.offset(0, y - origin.y, 0));
      const centerAt = y => origin.offset(1, y - origin.y, 1);
      const top = origin.y + spiral.height;
      const dropLimit = Math.max(1, Math.min(3, movementSettings?.maxDropDown ?? 2));
      const landingBelow = y => {
        for (let drop = 1; drop <= dropLimit && y - drop >= origin.y; drop++) {
          const landingY = y - drop;
          const floor = row(landingY - 1).map(pos => bot.blockAt(pos));
          if (landingY === origin.y) return floor.every(spiralGround) ? landingY : null;
          if (floor.every(block => plan.AIR.has(block?.name) || safeForestVine(block) ||
              (block?.name === name && fullSupport(block)))) {
            if (floor.some(block => block.name === name)) return landingY;
          } else return null;
        }
        return null;
      };
      if (!spiral.descending) {
        const previous = spiral.climbed ? steps[spiral.climbed - 1].offset(0, 1, 0) : foot;
        await walkTrunkStep(previous, signal);
        task.forestFooting ||= foot;
        while (spiral.climbed < steps.length) {
          const step = steps[spiral.climbed];
          const from = spiral.climbed ? steps[spiral.climbed - 1].offset(0, 1, 0) : foot;
          await climbSpiralStep(spiral, from, step, signal);
        }
        await clearSpiralCells(spiral, [...row(top), ...row(top + 1)], signal, { required: true });
        await centerOnTrunk(centerAt(top), signal);
        const crown = task.forestTrunk.filter(pos => pos.y >= top && pos.y - top <= settings.digReach && logAt(pos) &&
          (!spiral.short || spiralContains(spiral, pos))).sort((a, b) => a.y - b.y);
        const reserve = task.count ? Array.from({ length: spiral.height }, (_, i) => row(origin.y + i))
          .flat().filter(logAt).length : 0;
        await clearSpiralCells(spiral, crown, signal, { foliage: true, reserve });
        spiral.descending = true;
        onStatus("Ствол 2×2. Разбираю лестницу сверху вниз");
      }

      while (spiral.climbed) {
        const step = steps[spiral.climbed - 1];
        const center = centerAt(step.y + 1);
        const layer = row(step.y);
        const support = logAt(step) ? step : layer.find(logAt);
        if (support) {
          await releaseForestVine(signal);
          if (!onTrunkStep(center)) {
            if (!onSpiralLevel(spiral, center.y)) await walkTrunkStep(support.offset(0, 1, 0), signal);
            await centerOnTrunk(center, signal);
          }
          const centered = () => onTrunkStep(center) && logAt(support);
          await clearSpiralCells(spiral, layer.filter(pos => !pos.equals(support)), signal,
            { required: true, supported: centered });
          const landing = landingBelow(center.y);
          if (landing == null) throw new Error("Исчезла опора для спуска внутри ствола");
          const fallVines = [];
          for (let y = landing; y < step.y; y++) fallVines.push(...row(y).filter(pos => forestVine(bot.blockAt(pos))));
          await clearSpiralCells(spiral, fallVines, signal, { required: true, supported: centered });
          await digSpiralBlock(bot.blockAt(support), signal, () => centered() && landingBelow(center.y) === landing &&
            layer.every(pos => pos.equals(support) || plan.AIR.has(bot.blockAt(pos)?.name)) &&
            fallVines.every(pos => !forestVine(bot.blockAt(pos))));
        }
        const landing = landingBelow(center.y);
        if (landing == null) throw new Error("Исчезла опора для спуска внутри ствола");
        await waitOnSpiralLevel(spiral, landing, signal);
        spiral.climbed = landing - origin.y;
      }
      spiral.entryClearance = spiral.exitHeadroom;
      try {
        await clearEntryVines(spiral.exitHeadroom, signal);
        await walkTrunkStep(foot, signal);
      } finally {
        spiral.entryClearance = null;
      }
    } finally {
      if (!signal.aborted) bot.pathfinder.setMoveOptions?.(phaseSettings);
    }
  }
  // --- Crew coordination -------------------------------------------------
  function crewEnabled() {
    return Boolean(crew && task && !task.area && (["mine", "forest"].includes(task.kind) || farming.isFarming(task)));
  }
  function crewPosition() {
    const { x, y, z } = bot.entity.position;
    return { x, y, z };
  }
  function releaseSite(done = false, unreachable = false) {
    if (!site) return;
    const { scope, key } = site;
    site = null;
    if (task?.kind === "forest") task.rescanAt = 0;
    void Promise.resolve(crew?.request("release", { scope, key, done, unreachable })).catch(() => {});
  }
  async function claimSite(groups, chunks, signal, force = false) {
    const scope = crewTools.scopeOf(task);
    const layout = crewTools.layoutFor(task);
    const ranked = [...groups.values()].sort((a, b) => a.d - b.d).slice(0, 120);
    const reply = await crew.request("claim", {
      scope, dim: crewTools.dimensionOf(bot), pos: crewPosition(), force,
      sites: ranked.map(group => ({ ...crewTools.siteSummary(group),
        d: group.d - (group.positions.some(pos => task.mineVein?.has(plan.key(pos))) ? 1024 : 0) })),
      chunks, zone: layout.zone, zoneCap: layout.zoneCap,
    });
    guard(signal);
    const chosen = reply?.key ? groups.get(reply.key) : null;
    if (!chosen) {
      site = null;
      return null;
    }
    site = { scope, key: chosen.key, x: chosen.x, y: chosen.y, z: chosen.z, cap: chosen.cap, team: reply.team || 1 };
    task.exploreHops = 0;
    return chosen;
  }
  // Narrow the scanned candidates to this bot's site. Keep a live site; when
  // it is used up, report the scan to the crew and lease the best free site.
  async function assignSite(chunks, signal) {
    const dim = crewTools.dimensionOf(bot);
    const groups = crewTools.groupSites(task, task.candidates || [], bot.entity.position, dim);
    task.crewBlocked = 0;
    task.crewGroups = null;
    if (task.mineVein) {
      extendVein(task.candidates.map(pos => bot.blockAt(pos)).filter(allowed));
      if (!task.candidates.some(pos => task.mineVein.has(plan.key(pos)))) task.mineVein = null;
    }
    if (site && groups.has(site.key) && (!task.mineVein ||
        groups.get(site.key).positions.some(pos => task.mineVein.has(plan.key(pos))))) {
      site.pending = false;
      task.candidates = groups.get(site.key).positions;
      return;
    }
    if (site) {
      const done = site.key;
      releaseSite(!groups.has(done));
      if (task.kind === "forest" && done) task.replantDue = true;
    }
    const chosen = await claimSite(groups, chunks, signal);
    if (chosen) {
      // Capacity/ownership still wins if another bot holds the continuation.
      if (task.mineVein && !chosen.positions.some(pos => task.mineVein.has(plan.key(pos)))) task.mineVein = null;
      task.candidates = chosen.positions;
      return;
    }
    task.candidates = [];
    if (groups.size) {
      task.crewBlocked = groups.size;
      task.crewGroups = groups;
    }
  }
  // Nothing free nearby: travel to a site another bot reported, scout an
  // unexplored chunk, or as a last resort help a staffed site.
  async function crewNext(signal) {
    const scope = crewTools.scopeOf(task);
    if ((task.exploreHops || 0) < settings.maxExploreHops) {
      const reply = await crew.request("explore", {
        scope, dim: crewTools.dimensionOf(bot), pos: crewPosition(),
        origin: { x: task.origin.x, y: task.origin.y, z: task.origin.z }, radius: task.radius,
        avoid: [...(task.exploreAvoid || [])],
      });
      guard(signal);
      if (reply?.type === "site" || reply?.type === "chunk") {
        task.exploreHops = (task.exploreHops || 0) + 1;
        task.exploreTarget = reply;
        if (reply.type === "site")
          site = { scope, key: reply.key, x: reply.x, y: reply.y, z: reply.z, cap: reply.cap || 1, team: 1, pending: true };
        desired = "explore";
        return true;
      }
    }
    if (task.crewGroups?.size) {
      const chosen = await claimSite(task.crewGroups, [], signal, true);
      task.crewGroups = null;
      if (chosen) {
        task.crewBlocked = 0;
        task.candidates = chosen.positions;
        const candidates = nearbyTargets();
        if (candidates.length) {
          target = await chooseTarget(candidates);
          guard(signal);
          if (target) { desired = "move"; return true; }
        }
      }
    }
    return false;
  }
  async function explore(signal) {
    guard(signal);
    const goal = task.exploreTarget;
    task.exploreTarget = null;
    task.rescanAt = 0;
    if (!goal) {
      desired = "scan";
      return;
    }
    while (task.scaffold && (await descendScaffold(signal))) guard(signal);
    onStatus(goal.type === "site"
      ? `Иду к цели, которую нашёл другой бот: ${goal.x} ${goal.y} ${goal.z}`
      : `Разведка: иду в неисследованный чанк ${Math.floor(goal.x / 16)} ${Math.floor(goal.z / 16)}`);
    report(true);
    const scout = new GoalScout(goal.x, bot.entity.position.y, goal.z, goal.type === "site" ? 3 : 6);
    const movement = { ...bot.pathfinder.defaultMoveSettings };
    try {
      // Walk through existing caves and tunnels first. A scout digs its own
      // passage only when there is no way on foot, so the crew does not riddle
      // the ground with one tunnel per bot.
      bot.pathfinder.setMoveOptions?.({
        ...(task.kind === "forest" ? { ...FOREST_WALK, canPlace: false } : {}),
        canDig: false,
      });
      try {
        await navigateOnce(scout, signal, settings.moveTimeoutMs);
      } catch (error) {
        if (!(error instanceof NavigationError) || !movement.canDig) throw error;
        guard(signal);
        bot.pathfinder.setMoveOptions?.({ canDig: true });
        await navigate(scout, signal, settings.moveTimeoutMs, goal);
      }
    } catch (error) {
      if (error instanceof Interrupted || error instanceof WorkError || error instanceof InventoryFull) throw error;
      task.exploreAvoid ||= new Set();
      task.exploreAvoid.add(goal.type === "site" ? goal.key : goal.chunk);
      if (goal.type === "site") releaseSite(false, true);
      else void Promise.resolve(crew?.request("skip", { scope: crewTools.scopeOf(task), chunk: goal.chunk })).catch(() => {});
      onStatus(`Разведка: не дошёл (${error.message}); выбираю другое направление`);
    } finally {
      if (!signal.aborted) bot.pathfinder.setMoveOptions?.(movement);
    }
    guard(signal);
    desired = "scan";
  }
  async function replantSaplings(signal) {
    task.replantDue = false;
    if (task.kind !== "forest" || !task.saplings?.size) return;
    for (const [entryKey, entry] of [...task.saplings]) {
      guard(signal);
      if (entry.trunk?.some(pos => bot.blockAt(pos)?.name === entry.log)) continue;
      if (entry.soils[0].distanceTo(bot.entity.position) > 32) continue;
      const above = pos => bot.blockAt(pos.offset(0, 1, 0))?.name;
      const missing = entry.soils.filter(pos => above(pos) !== entry.sapling);
      if (missing.some(pos => !SAPLING_SOIL.has(bot.blockAt(pos)?.name) || !plan.AIR.has(above(pos)))) continue;
      const stock = () => bot.inventory.items().filter(value => value.name === entry.sapling && value.count > 0);
      // Wait for enough saplings to fill the entire footprint. A retry keeps
      // any matching saplings already placed before an interruption.
      if (stock().reduce((total, item) => total + item.count, 0) < missing.length) continue;
      while (task.scaffold && (await descendScaffold(signal))) guard(signal);
      try {
        for (const pos of missing) {
          const reachable = (feet) => {
            const soil = bot.blockAt(pos);
            const top = pos.offset(0.5, 1, 0.5);
            const eye = feet.offset(0, bot.entity.eyeHeight || 1.62, 0);
            return SAPLING_SOIL.has(soil?.name) && !plan.supportBlock(bot, soil, feet) &&
              eye.y > top.y && eye.distanceTo(top) <= settings.digReach - 0.5 &&
              (!bot.world?.raycast || visibleFace(soil, feet)?.y === 1);
          };
          if (!reachable(bot.entity.position)) await navigate(new GoalContainerAccess(pos, reachable), signal);
          if (above(pos) === entry.sapling) continue;
          const item = stock()[0];
          if (!item || !reachable(bot.entity.position) || !plan.AIR.has(above(pos))) break;
          if (bot.heldItem !== item) await operation(() => bot.equip(item, "hand"), signal);
          const face = new Vec3(0, 1, 0);
          await operation(async () => {
            const soil = bot.blockAt(pos);
            await aimAtBlock(soil, face, signal);
            guard(signal);
            if (!reachable(bot.entity.position) || !plan.AIR.has(above(pos))) return;
            await bot.placeBlock(soil, face);
            if (above(pos) === entry.sapling) {
              task.planted = (task.planted || 0) + 1;
              onStatus(`Посажен ${entry.sapling} на месте срубленного дерева`);
            }
          }, signal);
          if (above(pos) !== entry.sapling) break;
        }
      } catch (error) {
        if (error instanceof Interrupted || error instanceof WorkError || error instanceof InventoryFull) throw error;
        onStatus(`Саженец не посажен: ${error.message}`);
      }
      if (entry.soils.every(pos => above(pos) === entry.sapling)) task.saplings.delete(entryKey);
    }
  }
  // Split a field into 4x4 plots: one bot per plot, finishing it before the next.
  async function pickFarmAction(actions, signal) {
    const dim = crewTools.dimensionOf(bot);
    const rank = { harvest: 0, plant: 1, till: 2 };
    const byKey = new Map(actions.map((action) => [plan.key(action.position), action]));
    const groups = crewTools.groupSites(task, actions.map((action) => action.position), bot.entity.position, dim,
      (pos) => (rank[byKey.get(plan.key(pos))?.kind] ?? 2) * 6);
    task.crewBlocked = 0;
    const inside = (chosen) => {
      const keys = new Set(chosen.positions.map(plan.key));
      return actions.find((action) => keys.has(plan.key(action.position))) || null;
    };
    if (site && groups.has(site.key)) {
      site.pending = false;
      return inside(groups.get(site.key));
    }
    if (site) releaseSite(true);
    const chosen = await claimSite(groups, [], signal);
    if (chosen) return inside(chosen);
    task.crewBlocked = groups.size;
    return null;
  }
  async function scan(signal) {
    guard(signal);
    if (inventoryFull()) {
      if (!hasStorage())
        throw new WorkError(
          "Инвентарь заполнен. Нажмите «Принести мне добычу» или освободите место и продолжите",
        );
      desired = "deposit";
      return;
    }
    if (task.kind === "collect") {
      pickupOnly = true;
      const list = drops();
      if (list.length) {
        target = list[0];
        desired = "pickup";
      } else
        finish(
          task.missedDrops ? "частично" : "готово",
          "Доступный дроп в заданном радиусе собран",
        );
      return;
    }
    if (farming.isFarming(task)) {
      await awaitDrops(signal);
      if (drops().length) {
        pickupOnly = false;
        desired = "pickup";
        return;
      }
      target = await farming.scanFarming(bot, task, {
        inside: plan.insideTask, maxAttempts: settings.maxAttempts, scanLimit: settings.scanLimit,
        yieldControl: () => wait(bot.launcherTraffic?.workDelayMs || 0, signal).then(() => guard(signal)),
        pick: crewEnabled() ? (actions) => pickFarmAction(actions, signal) : undefined,
      });
      guard(signal);
      if (target) desired = "farming";
      else if (task.crewBlocked)
        finish(task.failed.size || task.missedDrops ? "частично" : "готово",
          `Мои грядки готовы: вспахано ${task.tilled || 0}, посажено ${task.planted || 0}, собрано ${task.harvested || 0}. ` +
          "Остальные участки обрабатывают другие боты");
      else finish(task.failed.size || task.missedDrops || (task.count && task.mined < task.count) ? "частично" : "готово",
        `Проход завершён: вспахано ${task.tilled || 0}, посажено ${task.planted || 0}, собрано ${task.harvested || 0}. ` +
        "Молодые растения оставлены расти; обрабатываются только загруженные грядки" +
        (task.lastFailure ? `; ${task.lastFailure}` : ""));
      return;
    }
    if (task.count && task.mined >= task.count) {
      task.forestSpiral = null;
      if (task.kind === "forest") await leaveForestHeight(signal);
      await awaitDrops(signal);
      if (drops().length) {
        pickupOnly = false;
        desired = "pickup";
        return;
      }
      await replantSaplings(signal);
      finish(task.missedDrops ? "частично" : "готово");
      return;
    }
    if (task.forestSpiral) {
      desired = "move";
      return;
    }
    if (task.forestTrunk) {
      const focused = !crewEnabled() || site ? trunkTargets() : [];
      const next = await chooseTarget(focused);
      guard(signal);
      if (next) {
        target = next;
        desired = "move";
        return;
      }
      if (focused.length) {
        // Another worker reserved the lower log. Let it release the target
        // before re-entering the scan state, keeping our place at the trunk.
        await wait(250, signal);
        desired = "idle";
        return;
      }
      await leaveForestHeight(signal);
      // Removing a tower can expose an old stump or a log missed from above.
      const exposed = !crewEnabled() || site ? await chooseTarget(trunkTargets()) : null;
      guard(signal);
      if (exposed) {
        target = exposed;
        desired = "move";
        return;
      }
      task.forestTrunk = null;
      task.forestWide = null;
      task.replantDue = true;
      await awaitDrops(signal);
    }
    const loose = drops();
    if (task.kind === "forest" && loose.length) {
      const support = await chooseTarget(logsUnderDrops(loose));
      guard(signal);
      if (support) {
        target = support;
        desired = "move";
        return;
      }
      if (task.forestTrunk) {
        await wait(250, signal);
        desired = "idle";
        return;
      }
    }
    if (loose.length) {
      pickupOnly = false;
      desired = "pickup";
      return;
    }
    if (task.replantDue && task.saplings?.size) {
      await replantSaplings(signal);
      guard(signal);
    }
    let result;
    if (task.area) result = await scanArea(signal);
    else {
      let candidates = nearbyTargets();
      if (!candidates.length || now() >= (task.rescanAt || 0)) {
        let chunks = [];
        const dim = crewTools.dimensionOf(bot);
        if (task.kind === "mine") {
          const found = await scanMine(bot, task, {
            limit: settings.scanLimit,
            index: mineIndex,
            allowed,
            yieldControl: () => wait(bot.launcherTraffic?.workDelayMs || 0, signal).then(() => guard(signal)),
          });
          task.candidates = found.candidates.map((block) => block.position);
          task.mineCandidates = task.candidates;
          task.scanRemaining = found.remaining;
          chunks = (found.chunks || []).map((chunk) => `${dim}:${chunk}`);
        } else {
          // A crew bot scouts away from the start point: scan around the bot,
          // still limited to the task radius by allowed().
          const from = bot.entity.position.floored();
          const localScan = crew || task.kind === "forest";
          const reach = localScan ? Math.ceil(task.radius + from.distanceTo(task.origin)) : task.radius;
          const find = (names) => bot.findBlocks({
            point: localScan ? from : task.origin,
            maxDistance: reach,
            count: settings.scanLimit,
            matching: names.map((name) => bot.registry.blocksByName[name].id),
            useExtraInfo: (block) => allowed(block),
          });
          if (task.kind === "forest" && task.leaves) {
            task.candidates = find(task.names.filter(plan.isWood));
            if (!task.candidates.length) task.candidates = find(task.names.filter(plan.isLeaves));
          } else task.candidates = find(task.names);
          if (crewEnabled()) {
            const farthest = task.candidates.length >= settings.scanLimit
              ? Math.max(...task.candidates.map((pos) => pos.distanceTo(from)))
              : reach;
            chunks = crewTools.scannedChunks(bot, task, from, farthest);
          }
        }
        task.rescanAt = now() + settings.rescanIntervalMs;
        if (crewEnabled()) await assignSite(chunks, signal);
        candidates = nearbyTargets();
      }
      result = {
        candidates,
        remaining: !candidates.length
          ? task.kind === "mine"
            ? task.scanRemaining
            : bot.findBlocks({
                point: task.origin,
                maxDistance: task.radius,
                count: 1,
                matching: task.names.map((name) => bot.registry.blocksByName[name].id),
              }).length
          : 0,
      };
    }
    guard(signal);
    if (!result.candidates.length) {
      if (task.area && (result.unloaded || result.remaining))
        throw new WorkError(
          `Область не закончена: осталось ${result.remaining} блоков; не загружено ${result.unloaded}. Уберите препятствия и продолжите`,
        );
      if (task.kind === "forest") await leaveForestHeight(signal);
      await awaitDrops(signal);
      if (drops().length) {
        pickupOnly = false;
        desired = "pickup";
        return;
      }
      await replantSaplings(signal);
      if (crewEnabled() && (await crewNext(signal))) return;
      const staffed = crewEnabled() && task.crewBlocked > 0;
      const scouted = crewEnabled() && (task.exploreHops || 0) > 0;
      let reason =
        staffed
          ? "Свободных целей нет: оставшиеся добывают другие боты"
          : task.count && task.mined < task.count
            ? scouted
              ? "Радиус разведан, целей больше нет; количество не достигнуто"
              : "Целей в загруженной части радиуса больше нет; количество не достигнуто"
            : scouted
              ? "Радиус разведан, доступные цели закончились"
              : "Доступные цели в загруженной части радиуса закончились";
      if (task.lastFailure) reason += `; ${task.lastFailure}`;
      finish(
        (task.count && task.mined < task.count) ||
          task.failed.size ||
          (!staffed && result.remaining) ||
          task.missedDrops
          ? "частично"
          : "готово",
        reason,
      );
      return;
    }
    target = task.area && task.kind !== "forest" ? result.candidates[0] : await chooseTarget(result.candidates);
    guard(signal);
    if (!target) {
      task.rescanAt = 0;
      await wait(250, signal);
      desired = "idle";
      return;
    }
    desired = "move";
  }
  async function move(signal) {
    guard(signal);
    if (task.forestSpiral) {
      const spiral = task.forestSpiral;
      const dim = crewTools.dimensionOf(bot);
      try {
        if (crewEnabled()) {
          const positions = [...spiral.logs.values()].filter(pos => bot.blockAt(pos)?.name === spiral.name);
          if (!positions.length) {
            task.forestSpiral = null;
            desired = "scan";
            return;
          }
          const lease = await crew.request("target", { dim, positions, all: true });
          spiral.reserved = lease?.all === true;
          guard(signal);
          if (!spiral.reserved) {
            await wait(250, signal);
            desired = "idle";
            return;
          }
        }
        task.forestTrunk = [...spiral.logs.values()];
        await spiralTrunk(spiral, signal);
      } catch (error) {
        guard(signal);
        if (error instanceof WorkError || error instanceof InventoryFull) throw error;
        if (spiral.climbed) throw new WorkError(`Не удалось продолжить спиральную рубку. ${error.message}`);
        onStatus(`Спиральная рубка прервана: ${error.message}`);
      } finally {
        if (spiral.reserved) {
          spiral.reserved = false;
          await Promise.resolve(crew.request("target", { dim, positions: [] })).catch(() => {});
        }
      }
      guard(signal);
      task.forestSpiral = null;
      desired = "scan";
      return;
    }
    const block = bot.blockAt(target.position);
    if (!allowed(block)) {
      desired = "scan";
      return;
    }
    while (
      task.kind !== "forest" && task.scaffold &&
      bot.entity.position.y > block.position.y + 1 &&
      (await descendScaffold(signal))
    )
      guard(signal);
    if (task.kind === "forest" && plan.isWood(block.name) && bot.world?.raycast) {
      const feet = bot.entity.position.floored();
      const floor = bot.blockAt(feet.offset(0, -1, 0));
      if (!task.forestFooting && bot.entity.onGround && floor?.boundingBox === "block" &&
          !plan.isWood(floor.name) && !plan.isLeaves(floor.name) && !task.scaffolds.has(plan.key(floor.position)))
        task.forestFooting = feet;
      const phaseSettings = { ...bot.pathfinder.defaultMoveSettings };
      try {
        bot.pathfinder.setMoveOptions?.(FOREST_WALK);
        if (!await approachTrunk(block, signal)) return;
      } catch (error) {
        if (error instanceof NavigationError && await returnForForestMaterials(signal)) return;
        if (error instanceof NavigationError && !task.scaffolds.size) await leaveForestHeight(signal);
        throw error;
      } finally {
        if (!signal.aborted) bot.pathfinder.setMoveOptions?.(phaseSettings);
      }
      desired = allowed(bot.blockAt(block.position)) ? "equip" : "scan";
      return;
    }
    if (plan.supportBlock(bot, block)) {
      const foot = bot.entity.position.floored();
      const exits = [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ]
        .map(([x, z]) => foot.offset(x, 0, z))
        .filter(
          (pos) =>
            bot.blockAt(pos)?.boundingBox === "empty" &&
            bot.blockAt(pos.offset(0, 1, 0))?.boundingBox === "empty" &&
            bot.blockAt(pos.offset(0, -1, 0))?.boundingBox === "block" &&
            !plan.FLUIDS.has(bot.blockAt(pos)?.name),
        );
      if (!exits.length) throw new Error("Нельзя безопасно отойти с блока под ногами");
      await navigate(
        new goals.GoalCompositeAny(...exits.map((pos) => new goals.GoalBlock(pos.x, pos.y, pos.z))),
        signal,
      );
    }
    // A look-at goal raycasts the live world, so it cannot see through blocks
    // that only the planned route has removed. Reach an adjacent cell first
    // for enclosed ore, then aim against the updated world.
    if (task.routeDig && !visibleFace(block) && bot.canSeeBlock?.(block) === false)
      await navigate(
        new goals.GoalMiningApproach(block.position, task.tunnel ? task.area.min.y : block.position.y),
        signal,
        settings.moveTimeoutMs,
        block.position,
      );
    if (!allowed(bot.blockAt(target.position))) {
      desired = "scan";
      return;
    }
    if (task.routeDig && bot.world?.raycast) {
      // The adjacent feet cell can be open while a block above the ore still
      // hides its face from eye height. Clear only the actual ray obstruction.
      for (let attempt = 0; attempt < 8; attempt++) {
        guard(signal);
        const eye = bot.entity.position.offset(0, bot.entity.eyeHeight || 1.62, 0);
        const center = block.position.offset(0.5, 0.5, 0.5);
        const hit = bot.world.raycast(eye, center.minus(eye).normalize(), 4);
        if (visibleFace(block) || !hit || hit.position.equals(block.position)) break;
        const obstruction = bot.blockAt(hit.position);
        await operation(
          () => routeDig(obstruction, true, "raycast"),
          signal,
          Math.max(settings.operationTimeoutMs, tool.getDigTime(obstruction, bot.heldItem) + 5000),
        );
      }
    }
    if (!visibleFace(block)) await navigate(miningGoal(block), signal, settings.moveTimeoutMs, block.position);
    if (!allowed(bot.blockAt(target.position))) {
      desired = "scan";
      return;
    }
    desired = "equip";
  }
  async function farm(signal) {
    const reachable = (block, top, feet = bot.entity.position) => {
      if (!block) return false;
      const height = Math.max(0.5, ...(block.shapes || []).map((shape) => shape[4]));
      const aim = block.position.offset(0.5, top ? height - 0.001 : height / 2, 0.5);
      const eye = feet.offset(0, bot.entity.eyeHeight || 1.62, 0);
      const distance = eye.distanceTo(aim);
      if (distance > settings.digReach || (top && eye.y <= aim.y)) return false;
      if (!bot.world?.raycast) return bot.canSeeBlock?.(block) !== false;
      const hit = bot.world.raycast(eye, aim.minus(eye).normalize(), distance + 0.002);
      // Crops have no collision shapes: an unobstructed ray can end in air.
      return hit ? hit.position.equals(block.position) : !top;
    };
    await farming.executeFarming(bot, task, target, {
      guard: () => guard(signal),
      operation: (factory) => operation(factory, signal),
      aim: (block, face) => aimAtBlock(block, face, signal),
      dig: (block) => digWithAim(block, (settings.smoothAim && visibleFace(block)) || "raycast", signal, bot.dig.bind(bot)),
      approach: async (block, top) => {
        if (!reachable(block, top))
          await navigate(new GoalContainerAccess(block.position, (feet) => reachable(block, top, feet)), signal);
        guard(signal);
        if (!reachable(bot.blockAt(block.position), top)) throw new Error("Грядка вне досягаемости или закрыта");
      },
      confirm: async (predicate, message) => {
        const deadline = now() + 1500;
        while (!predicate() && now() < deadline) await wait(25, signal);
        guard(signal);
        if (!predicate()) throw new Error(message);
      },
      fail: (message) => { throw new WorkError(message); },
      remainingDurability: plan.remainingDurability,
      minToolDurability: settings.minToolDurability,
      trackDig,
    });
    guard(signal);
    desired = "scan";
    report(true);
  }
  async function selectTool(block, signal) {
    const held = bot.heldItem ?? null;
    let candidates = bot.inventory
      .items()
      .filter(
        (item) =>
          plan.remainingDurability(bot, item) > settings.minToolDurability &&
          block.canHarvest(item.type),
      );
    if (plan.isWood(block.name)) {
      const axes = candidates.filter((item) => item.name.endsWith("_axe"));
      if (axes.length) candidates = axes;
      else if (block.canHarvest(null)) candidates = [null];
    } else if (block.canHarvest(null)) candidates.push(null);
    candidates.sort((a, b) => tool.getDigTime(block, a) - tool.getDigTime(block, b) ||
      (held ? Number(b === held) - Number(a === held) : 0));
    if (!candidates.length)
      throw new WorkError(
        `Нет подходящего инструмента для ${block.name}. Положите инструмент в инвентарь и продолжите`,
      );
    const selected = candidates[0];
    if (selected !== held)
      await operation(() => (selected ? bot.equip(selected, "hand") : bot.unequip("hand")), signal);
    if (!block.canHarvest(bot.heldItem?.type ?? null))
      throw new WorkError("Нужен инструмент, который сохраняет дроп блока");
  }
  async function equip(signal) {
    const block = bot.blockAt(target.position);
    if (!allowed(block)) {
      desired = "scan";
      return;
    }
    await selectTool(block, signal);
    desired = "dig";
  }
  async function harvestBlock(block, signal, check, digBlock = originalDig) {
    await releaseForestVine(signal);
    if (!bot.canDigBlock(block)) throw new Error("Блок вне досягаемости");
    const face = visibleFace(block);
    if (!face) throw new Error("Грань блока закрыта; выбираю другую цель");
    if (bot.heldItem && plan.remainingDurability(bot, bot.heldItem) <= settings.minToolDurability)
      throw new WorkError("Инструмент почти сломан. Замените его и продолжите");
    if (!block.canHarvest(bot.heldItem?.type ?? null))
      throw new WorkError("Инструмент сменился; проверьте инвентарь");
    guard(signal);
    if (bot.setControlState)
      await waitForMiningGround(bot, () => {
        guard(signal);
        return false;
      });
    const counted = matchesTarget(block);
    const temporary = task.kind === "forest" && forestSupport(block);
    await operation(
      () => digWithAim(block, face, signal, (current, ...args) => {
        if (bot.blockAt(current.position)?.type !== current.type) throw new Error("Блок изменился во время наведения");
        check();
        trackDig(current, temporary);
        return digBlock(current, ...args);
      }),
      signal,
      Math.max(settings.operationTimeoutMs, tool.getDigTime(block, bot.heldItem) + 5000),
    );
    await confirmBlockRemoved(block, signal);
    if (counted) task.mined++;
    task.failed.delete(plan.key(block.position));
  }
  async function confirmBlockRemoved(block, signal) {
    // Mineflayer usually resolves after the update; allow a delayed server ack.
    const confirmBy = now() + 1000;
    while (bot.blockAt(block.position)?.type === block.type && now() < confirmBy) await wait(25, signal);
    if (bot.blockAt(block.position)?.type === block.type) throw new Error("Сервер не подтвердил разрушение блока");
  }
  async function dig(signal) {
    if (inventoryFull() || (task.count && task.mined >= task.count)) {
      desired = "scan";
      return;
    }
    const block = bot.blockAt(target.position);
    if (!allowed(block)) {
      desired = "scan";
      return;
    }
    await harvestBlock(block, signal, () => {
      if (plan.supportBlock(bot, block)) throw new Error("Бот стоит на выбранном блоке");
      if (crew && underPlayer(plan.key(block.position))) throw new Error("На блоке стоит другой бот");
    }, bot.dig.bind(bot));
    if (task.forestTrunk && plan.isWood(block.name)) retryExposedLogs();
    if (task.kind === "mine" || task.area) await lightPassage(signal);
    const next =
      (!task.area || task.forestTrunk) &&
      (!task.count || task.mined < task.count) &&
      await chooseTarget(task.forestTrunk ? trunkTargets() : nearbyTargets());
    guard(signal);
    const reachable = next && !plan.supportBlock(bot, next) && visibleFace(next);
    if (reachable || (next && task.forestTrunk)) {
      target = next;
      desired = reachable && !task.forestSpiral ? "equip" : "move";
      return;
    }
    if (task.forestTrunk) {
      desired = "scan";
      return;
    }
    await awaitDrops(signal);
    pickupOnly = false;
    desired = "pickup";
    report();
  }
  function dropGoal(entity, nearby = false, previousFeet = null) {
    const radius = nearby ? 1.15 : 0.75;
    const below = nearby ? 0.5 : 0.25;
    const above = nearby ? 1.85 : 1.5;
    const goal = goals.GoalFollowEntity.fromEntity(entity, radius, { dynamic: true });
    const horizontal = nearby
      ? (dx, dz) => Math.max(Math.abs(dx), Math.abs(dz))
      : Math.hypot;
    goal.distHeuristic = (node) => {
      const pos = node.exitPos ?? node;
      const dy = entity.position.y - pos.y;
      return Math.hypot(horizontal(entity.position.x - pos.x, entity.position.z - pos.z), Math.max(0, -dy - below, dy - above));
    };
    goal.isEnd = (node) => {
      const pos = node.exitPos ?? node;
      const { x, y, z } = entity.position;
      const dx = x - pos.x, dy = y - pos.y, dz = z - pos.z;
      // A nearby stance can still overlap the pickup box at a corner or on a ledge.
      return horizontal(dx, dz) <= radius && dy >= -below && dy <= above &&
        (!previousFeet || previousFeet.distanceTo(pos) >= 0.4);
    };
    goal.hasChanged = (_event, moved) => moved === entity &&
      Math.hypot(goal.x - entity.position.x, goal.y - entity.position.y, goal.z - entity.position.z) >= 0.5;
    return goal;
  }
  async function approachDrop(entity, done, signal) {
    const forest = task.kind === "forest";
    const timeout = forest ? Math.min(settings.pickupTimeoutMs, FOREST_STALL_MS) : settings.pickupTimeoutMs;
    const phaseSettings = { ...bot.pathfinder.defaultMoveSettings };
    const waitForPickup = async (until) => {
      while (!done() && now() < until) await wait(50, signal);
    };
    let waitUntil = 0;
    let previousFeet = null;
    try {
      const goal = dropGoal(entity);
      try {
        if (phaseSettings.canDig) {
          await navigate(goal, signal, timeout, () => entity.position);
        } else {
          bot.pathfinder.setMoveOptions?.({ ...NO_SPRINT, allowParkour: false, canDig: false, canPlace: false });
          await navigateOnce(goal, signal, timeout);
        }
        if (!done() && goal.isEnd({ exitPos: bot.entity.position })) {
          waitUntil = now() + timeout;
          const arrival = entity.position.clone();
          await waitForPickup(Math.min(waitUntil, now() + PICKUP_SETTLE_MS));
          if (!done() && arrival.distanceTo(entity.position) < 0.5) previousFeet = bot.entity.position.clone();
        }
      } catch (error) {
        guard(signal);
        if (!done() && !(error instanceof NavigationError)) throw error;
      }
      if (done()) return;

      bot.pathfinder.setMoveOptions?.({
        ...phaseSettings,
        ...(forest ? FOREST_WALK : previousFeet ? NO_SPRINT : {}),
        canDig: false,
      });
      try {
        await navigateOnce(dropGoal(entity, true, previousFeet), signal, timeout);
        await waitForPickup(Math.max(waitUntil, now() + timeout));
      } catch (error) {
        guard(signal);
        if (!done() && !(error instanceof NavigationError)) throw error;
        // The first stance can still work after the server's pickup delay.
        await waitForPickup(waitUntil);
      }
    } finally {
      if (!signal.aborted) bot.pathfinder.setMoveOptions?.(phaseSettings);
    }
  }
  async function pickup(signal) {
    const supplies = task.forestSupplyDrops;
    task.forestSupplyDrops = null;
    for (const entity of pickupOnly ? [target] : drops().filter(entity => !supplies || supplies.has(entity.id))) {
      guard(signal);
      if (entity.isValid === false || picked.has(entity.id)) continue;
      if (inventoryFull()) {
        if (!hasStorage())
          throw new WorkError(
            "Нет места для дропа. Нажмите «Принести мне добычу» или освободите инвентарь",
          );
        desired = "deposit";
        return;
      }
      let collected = false;
      const collectedEvent = (collector, item) => {
        if (collector.id === bot.entity.id && item.id === entity.id) collected = true;
      };
      bot.on("playerCollect", collectedEvent);
      try {
        const done = () => collected || picked.has(entity.id) || entity.isValid === false;
        await clearDropFoliage(entity, done, signal);
        if (!done()) await approachDrop(entity, done, signal);
        if (!collected && !picked.has(entity.id)) {
          failedDrop(entity);
        }
      } catch (error) {
        if (collected || picked.has(entity.id)) continue;
        if (error instanceof Interrupted || error instanceof WorkError || error instanceof InventoryFull) throw error;
        failedDrop(entity);
      } finally {
        bot.off("playerCollect", collectedEvent);
      }
    }
    desired = "scan";
  }
  function failedDrop(entity) {
    const key = `item:${entity.id}`;
    const attempts = (task.failed.get(key) || 0) + 1;
    task.failed.set(key, attempts);
    if (attempts === settings.maxAttempts) task.missedDrops++;
  }
  async function deposit(signal) {
    if (!hasStorage()) throw new WorkError("Добавьте сундук или группу сундуков во вкладке «Добыча»");
    if (task.kind === "forest" && task.scaffolds.size) await leaveForestHeight(signal);
    const depositOnly = task.kind === "deposit";
    const depositRevision = revision;
    const positions = storagePositions();
    const firstLoot = bot.inventory.items().find(item => !plan.keepItem(bot, item));
    const preferred = firstLoot && storage.storageGroupForItem(settings.storageGroups, firstLoot, bot.registry)?.chests[0];
    let unmatched;
    try {
      unmatched = await withStorageTurn(bot, crew, positions, {
        signal, wait, status: setDepositDetail,
        preferred,
        approach: (position, moveSignal) => navigate(new goals.GoalNear(position.x, position.y, position.z, 8), moveSignal),
        walk: (position, moveSignal = signal, radius = 0.22) => walkAtStorage(new goals.GoalNear(position.x, position.y, position.z, radius), moveSignal),
        onStalled: () => { closeStorageWindow(); void halt().catch(() => {}); },
      }, async (leave, turnSignal = signal, turn) => {
        storageTurn = turn || null;
        try { return await depositInventory(turnSignal); }
        finally {
          if (revision === depositRevision) closeStorageWindow();
          if (leave && !turnSignal.aborted && task && bot.health > 0) {
            try { await leave(); }
            catch (error) {
              // Cancellation must propagate even when unloading already completed.
              // eslint-disable-next-line no-unsafe-finally
              if (signal.aborted) throw error;
              onStatus(`Не удалось отойти от склада: ${error.message}`);
            }
          }
        }
      });
    } finally { depositDetail = ""; storageTurn = null; }
    if (depositOnly) finish("готово", unmatched ? `Без подходящей группы у бота осталось ${unmatched} предметов` : "");
  }
  function storagePositions() {
    if (cachedStorageGroups !== settings.storageGroups || cachedChest !== chest) {
      cachedStorageGroups = settings.storageGroups;
      cachedChest = chest;
      cachedStoragePositions = [...(chest ? [chest] : []), ...settings.storageGroups.filter(group => group.enabled).flatMap(group => group.chests)];
    }
    return cachedStoragePositions;
  }
  function nearStorage(position) {
    return storagePositions().some(p => Math.hypot(p.x - position.x, p.z - position.z) < 9 && Math.abs(p.y - position.y) < 16);
  }
  function protectsStorageBlock(block) {
    if (!nearStorage(block.position)) return false;
    // A warehouse above a quarry must not turn the whole excavation into a
    // protected cylinder. Escape through natural terrain below access level;
    // retain built floors/stairs and the immediate support of every container.
    if (!ESCAPE_TERRAIN.has(block.name)) return true;
    return storagePositions().some(p => Math.hypot(p.x - block.position.x, p.z - block.position.z) < 9 &&
      Math.abs(p.y - block.position.y) < 16 &&
      (bot.entity.position.y >= p.y - 1 || block.position.y >= p.y ||
       (Math.abs(p.x - block.position.x) <= 1 && Math.abs(p.z - block.position.z) <= 1 && block.position.y >= p.y - 1)));
  }
  function protectsStoragePlacement(position) {
    return storagePositions().some(p => Math.hypot(p.x - position.x, p.z - position.z) < 9 &&
      Math.abs(p.y - position.y) < 16 && position.y >= p.y - 1);
  }
  function setDepositDetail(message) {
    depositDetail = message;
    report(true);
  }
  async function walkAtStorage(goal, signal) {
    const previous = { ...bot.pathfinder.defaultMoveSettings };
    const walkingRevision = revision;
    const cancelWalk = () => {
      if (walkingRevision === revision) void bot.pathfinder.stop().catch(() => {});
    };
    signal.addEventListener("abort", cancelWalk, { once: true });
    storageWalking = true;
    bot.pathfinder.setMoveOptions?.(storageMoveOptions(bot, previous));
    try { return await navigate(goal, signal); }
    finally {
      signal.removeEventListener("abort", cancelWalk);
      storageWalking = false;
      if (!abort.signal.aborted && walkingRevision === revision) bot.pathfinder.setMoveOptions?.(previous);
    }
  }
  async function depositInventory(signal) {
    const depositRevision = revision;
    if (!hasStorage()) throw new WorkError("Добавьте сундук или группу сундуков во вкладке «Добыча»");
    const before = bot.inventory.emptySlotCount();
    const groups = settings.storageGroups.length ? storage.normalizeStorageGroups(settings.storageGroups) :
      [{ id: "legacy", name: "Сундук", enabled: true, filters: ["#all"], chests: [chest] }];
    let scaffoldReserve = task.scaffold ? settings.travelBlockReserve : 0;
    let woodReserve = task.forestTrunk && task.scaffold ? Math.min(16, scaffoldReserve) : 0;
    const buckets = new Map();
    let unmatched = 0;
    for (const item of [...bot.inventory.items()]) {
      if (plan.keepItem(bot, item)) continue;
      if (farming.isFarming(task) && farming.CROPS.some((crop) => item.name === crop.seed)) continue;
      if (task.kind === "forest" && task.replantSaplings && /(?:_sapling|_propagule)$/.test(item.name)) continue;
      const keep = plan.SCAFFOLD_ITEMS.has(item.name) ? Math.min(item.count, scaffoldReserve) :
        forestMaterial(item) ? Math.min(item.count, scaffoldReserve, woodReserve) : 0;
      if (forestMaterial(item)) woodReserve -= keep;
      scaffoldReserve -= keep;
      const remaining = item.count - keep;
      if (!remaining) continue;
      const group = storage.storageGroupForItem(groups, item, bot.registry);
      if (!group) { unmatched += remaining; continue; }
      if (!buckets.has(group.id)) buckets.set(group.id, { group, entries: [] });
      buckets.get(group.id).entries.push({ item, remaining });
    }
    const blocked = [];
    for (const { group, entries } of buckets.values()) {
      const failures = [];
      let fullChests = 0;
      for (const position of group.chests) {
        guard(signal);
        if (!entries.some((entry) => entry.remaining)) break;
        const statusKey = `${group.id}:${storage.key(position)}`;
        for (let attempt = 0; attempt < 2; attempt++) try {
          await approachStorage(position, signal);
          // The route may consume building supplies while escaping a pit.
          // Reconcile planned transfers with live inventory, allocating each
          // stack once, so used blocks are not reported as a full warehouse.
          const stock = storage.carriedItems(bot, chestWindow).map(item => ({ item, count: item.count }));
          for (const entry of entries) {
            let available = 0;
            for (const stack of stock) {
              if (!storage.sameStack(stack.item, entry.item)) continue;
              const taken = Math.min(stack.count, entry.remaining - available);
              available += taken; stack.count -= taken;
            }
            entry.remaining = available;
          }
          setDepositDetail(`Выгружаю: ${group.name} · ${storage.key(position)}`);
          await transferStorage(entries, position, signal);
          const full = entries.some((entry) => entry.remaining);
          if (full) fullChests++;
          storageStatus.set(statusKey, { state: full ? "full" : "ok",
            message: full ? "Нет места для оставшейся добычи" : "Выгрузка выполнена" });
          break;
        } catch (error) {
          if (signal.aborted || error instanceof Interrupted) throw error;
          if (attempt === 0 && error.retryStorage) {
            setDepositDetail("Выгрузка не подтверждена: проверяю доступ и повторяю оставшиеся предметы");
            continue;
          }
          storageStatus.set(statusKey, { state: "unavailable", message: error.message });
          failures.push(`${storage.key(position)}: ${error.message}`);
          onStatus(`${group.name}: ${error.message}; пробую следующий сундук`);
          break;
        } finally { if (revision === depositRevision) closeStorageWindow(); report(true); }
      }
      const left = entries.reduce((count, entry) => count + entry.remaining, 0);
      if (left) {
        const reasons = [];
        if (fullChests) reasons.push("нет места; освободите или добавьте сундуки");
        if (failures.length) reasons.push(`сундуки недоступны (${failures.join("; ")})`);
        blocked.push(`${group.name}: ${left} предметов — ${reasons.join("; ")}`);
      }
    }
    if (blocked.length) throw new WorkError(`Не удалось выгрузить ${blocked.join("; ")}. После устранения причины продолжите задачу`);
    if (task.kind === "deposit") {
      return unmatched;
    }
    if (bot.inventory.emptySlotCount() <= before || inventoryFull())
      throw new WorkError(unmatched ? `Нет места: ${unmatched} предметов без подходящей группы сундуков` :
        "Не удалось освободить достаточно места; инструменты и еда сохранены");
    desired = trackedDrops.size ? "pickup" : "scan";
  }
  function closeStorageWindow() {
    const window = chestWindow;
    chestWindow = null;
    if (window && (!bot.currentWindow || bot.currentWindow === window)) window.close();
  }
  async function transferStorage(entries, position, signal) {
    const window = chestWindow, job = task, groups = [];
    const before = storage.carriedItems(bot, window);
    for (const entry of entries) {
      let group = groups.find(group => storage.sameStack(group.item, entry.item));
      if (!group) {
        group = { item: entry.item, before: storage.stackCount(before, entry.item), requested: 0, entries: [] };
        groups.push(group);
      }
      group.entries.push(entry);
    }
    let failure;
    for (const entry of entries) {
      guard(signal);
      const amount = Math.min(entry.remaining, storage.containerCapacity(window, entry.item, bot.registry));
      if (!amount) continue;
      const group = groups.find(group => storage.sameStack(group.item, entry.item));
      try {
        if (Number.isInteger(window.id) && (bot.currentWindow !== window ||
            !warehouseClick(bot, bot.blockAt(plan.position(position)), bot.entity.position, false)))
          throw Object.assign(new Error("Доступ к сундуку потерян до передачи предметов"), { retryStorage: true });
        group.requested += amount;
        await operation(() => {
          transferTask = Promise.resolve(window.deposit(entry.item.type, entry.item.metadata, amount, entry.item.nbt));
          return transferTask;
        }, signal);
      } catch (error) { failure = error; break; }
    }
    if (!groups.some(group => group.requested)) { if (failure) throw failure; return; }
    // Modern inventory clicks are optimistic: a resolved deposit is not a
    // server acknowledgement. Reopen while holding the same storage turn to
    // obtain window_items with authoritative player slots before counting loot.
    if (bot._client && Number.isInteger(window.id) && Number.isInteger(window.inventoryEnd) &&
        bot.supportFeature?.("transactionPacketExists") === false) {
      guard(signal);
      closeStorageWindow();
      setDepositDetail("Проверяю подтверждение выгрузки сервером");
      await approachStorage(position, signal);
    }
    const after = storage.carriedItems(bot, chestWindow);
    let missing = 0;
    for (const group of groups) {
      let confirmed = Math.min(group.requested, Math.max(0, group.before - storage.stackCount(after, group.item)));
      missing += group.requested - confirmed;
      job.deposited += confirmed;
      for (const entry of group.entries) {
        const amount = Math.min(entry.remaining, confirmed);
        entry.remaining -= amount; confirmed -= amount;
      }
    }
    report(true);
    guard(signal);
    if (missing) throw Object.assign(new Error(`Сервер не подтвердил передачу ${missing} предметов; лут не засчитан как выгруженный`), { retryStorage: true });
    if (failure) throw failure;
  }
  async function approachStorage(position, signal) {
    setDepositDetail("Прокладываю путь к складу, ищу выход из выработки");
    if (storageTurn) await storageTurn.enterChest(position);
    const chestPosition = plan.position(position);
    let block = bot.blockAt(chestPosition);
    if (!block || bot.entity.position.distanceTo(chestPosition) > 6) {
      // A distant container is a travel destination first. The positional
      // goal enables remembered cave exits and ascent planning even when its
      // chunk is already loaded above us. Use face visibility only nearby.
      await navigate(new goals.GoalNear(chestPosition.x, chestPosition.y, chestPosition.z, 3), signal);
      block = bot.blockAt(chestPosition);
    }
    if (!block || !/(?:chest|barrel|shulker_box)$/.test(block.name))
      throw new Error("Сундук не загружен или отсутствует");
    // Retain a positional goal through the final approach so ascent, remembered
    // exits and chunk-frontier routing still work if the chest is above us.
    // Chests have inset collision shapes; arrival requires a clickable surface.
    const goal = new GoalContainerAccess(block.position, (feet) => Boolean(containerClick(block, feet)));
    if (!storageTurn && !goal.isEnd({ exitPos: bot.entity.position })) await walkAtStorage(goal, signal);
    bot.clearControlStates?.();
    bot.setControlState?.("sneak", false);
    // Sneaking with a tool suppresses container interaction. Give Mineflayer
    // one physics tick to publish the released sneak flag to the server.
    if (bot.waitForTicks) await operation(() => bot.waitForTicks(1), signal);
    block = bot.blockAt(chestPosition);
    if (!block || !/(?:chest|barrel|shulker_box)$/.test(block.name))
      throw new Error("Контейнер исчез во время подхода");
    let click = containerClick(block);
    // A colleague can move into the ray or push us during the handoff. Ask it
    // to clear the approach and retry the reserved bay before failing a task.
    for (let retry = 0; !click && retry < 3 && bot.launcherTraffic?.enabled !== false; retry++) {
      const eye = bot.entity.position.offset(0, bot.entity.eyeHeight || 1.62, 0);
      const blockers = blockingPlayers(bot, eye, block.position.offset(0.5, 0.5, 0.5));
      bot.launcherTraffic?.requestClearance?.(blockers.map(e => e.username));
      setDepositDetail(blockers.length ? "Освобождаю подход: другие боты отходят от сундука" : "Поправляю позицию у сундука");
      await wait(350, signal);
      // A body in the click ray is not a bad standing position. Moving back
      // through the entrance while it passes creates a loop on narrow bridges.
      if (!blockers.length) {
        if (storageTurn) await storageTurn.enterChest(position);
        else await walkAtStorage(goal, signal);
      }
      bot.clearControlStates?.();
      bot.setControlState?.("sneak", false);
      if (bot.waitForTicks) await operation(() => bot.waitForTicks(1), signal);
      click = containerClick(block);
    }
    if (!click) throw new Error(`Нет доступной грани сундука в пределах ${CONTAINER_REACH} блоков`);
    if (bot.currentWindow) throw new Error("Закройте открытое окно перед выгрузкой");
    const opening = new AbortController();
    const cancelled = () => opening.abort();
    signal.addEventListener("abort", cancelled, { once: true });
    const timer = setTimeout(cancelled, settings.operationTimeoutMs);
    try {
      chestWindow = await operation(() => openContainer(block, click, opening.signal), signal, settings.operationTimeoutMs + 1000);
    } catch (error) {
      if (opening.signal.aborted && !signal.aborted) throw Object.assign(
        new Error("Сундук не открылся: проверьте крышку и доступ на сервере", { cause: error }), { retryStorage: true });
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancelled);
    }
  }
  function containerClick(block, feet = bot.entity.position) {
    return warehouseClick(bot, block, feet);
  }
  async function openContainer(block, click, signal) {
    // Mineflayer's openContainer leaves its windowOpen listener alive after a
    // cancelled request. A later retry can then resolve both calls and close
    // the new window under deposit. Own only this opening's event listeners.
    if (!bot.activateBlock) return bot.openContainer(block, click.face, click.cursor);
    clearCancelledOpen();
    let cancelOpening = () => {};
    const opening = new Promise((resolve, reject) => {
      const cleanup = () => {
        bot.off("windowOpen", opened);
        bot.off("end", cancel);
        signal.removeEventListener("abort", cancel);
      };
      const opened = (window) => { cleanup(); resolve(window); };
      const cancel = () => {
        cleanup();
        const late = (window) => {
          clearCancelledOpen();
          if (bot.currentWindow === window) window.close();
        };
        const timer = setTimeout(() => clearCancelledOpen(), 2500);
        timer.unref?.();
        clearCancelledOpen = () => {
          clearTimeout(timer);
          bot.off("windowOpen", late);
          clearCancelledOpen = () => {};
        };
        bot.on("windowOpen", late);
        reject(new Interrupted());
      };
      cancelOpening = cancel;
      bot.on("windowOpen", opened);
      bot.once("end", cancel);
      signal.addEventListener("abort", cancel, { once: true });
    });
    const activation = Promise.resolve().then(() => {
      guard(signal);
      return activateContainer(bot, block, click, () => guard(signal));
    });
    try {
      const [window] = await Promise.all([opening, activation]);
      if (!/minecraft:(?:generic|container|.*chest|barrel|.*shulker_box)/.test(window.type || "")) {
        window.close();
        throw new Error("Сервер открыл другое меню вместо контейнера");
      }
      return window;
    } catch (error) {
      if (!signal.aborted) cancelOpening();
      await activation.catch(() => {});
      throw error;
    }
  }
  async function deliver(signal) {
    guard(signal);
    if (!task.prepared) {
      while (
        deliveryContext?.task?.scaffold &&
        (await descendScaffold(signal, deliveryContext.task))
      )
        guard(signal);
      task.returnPoint = bot.entity.position.clone();
      task.prepared = true;
    }
    let owner = task.owner();
    rememberOwner(owner);
    if (!owner || owner.isValid === false) {
      // Far from the owner the server stops sending the player. Walk back to
      // where the owner was last seen (or where the work started) first.
      const anchor = ownerSeen || deliveryContext?.task?.origin;
      if (!anchor)
        throw new WorkError("Владелец не виден. Подойдите ближе и нажмите «Продолжить»");
      onStatus(`Владелец далеко: иду туда, где видел его в последний раз (${Math.floor(anchor.x)} ${Math.floor(anchor.y)} ${Math.floor(anchor.z)})`);
      for (let leg = 0; leg < 24; leg++) {
        guard(signal);
        owner = task.owner();
        if ((owner && owner.isValid !== false) || bot.entity.position.distanceTo(anchor) <= 6) break;
        await navigate(new goals.GoalNear(anchor.x, anchor.y, anchor.z, 4), signal, settings.moveTimeoutMs, anchor);
      }
      owner = task.owner();
      if (!owner || owner.isValid === false)
        throw new WorkError("Дошёл до места, где видел владельца, но его там нет. Подойдите ближе и нажмите «Продолжить»");
    }
    const goal = goals.GoalFollowEntity.fromEntity(owner, 2, { dynamic: true });
    const nearOwner = goal.isEnd.bind(goal);
    goal.isEnd = (node) => nearOwner(node) && Math.abs((node.exitPos || node).y - goal.y) <= 1;
    try {
      await navigate(goal, signal, settings.moveTimeoutMs, () => owner.position);
    } catch (error) {
      if (error instanceof NavigationError && ["noPath", "timeout"].includes(error.reason)) {
        const blocks = bot.inventory.items().some((item) => plan.SCAFFOLD_ITEMS.has(item.name));
        throw new WorkError(blocks
          ? "Не найден безопасный выход к владельцу; проверьте препятствия и продолжите"
          : "Для выхода нужны строительные блоки: булыжник, колотый глубинный сланец или земля");
      }
      throw error;
    }
    let scaffoldReserve = settings.travelBlockReserve;
    let retained = 0;
    for (const item of [...bot.inventory.items()]) {
      guard(signal);
      if (plan.keepItem(bot, item)) continue;
      const keep = plan.SCAFFOLD_ITEMS.has(item.name) ? Math.min(item.count, scaffoldReserve) : 0;
      scaffoldReserve -= keep;
      retained += keep;
      const amount = item.count - keep;
      if (!amount) continue;
      const currentOwner = task.owner();
      if (
        !currentOwner ||
        currentOwner.isValid === false ||
        currentOwner.position.distanceTo(bot.entity.position) > 3.5
      )
        throw new WorkError("Владелец отошёл. Добыча сохранена; подойдите ближе и продолжите");
      await operation(() => bot.lookAt(currentOwner.position.offset(0, 1, 0), true), signal);
      await operation(() => amount === item.count
        ? bot.tossStack(item)
        : bot.toss(item.type, item.metadata, amount), signal);
      task.delivered += amount;
      report(true);
    }
    onStatus(`Выброшено для владельца: ${task.delivered} предметов. Для пути оставлено ${retained} блоков. Возвращаюсь к месту работы`);
    task.deliveryPhase = "return";
    desired = "return";
  }
  async function returnToWork(signal) {
    // A pillar fills the original shaft. Walk to its top before dismantling
    // our own supports; a walking search cannot see through the filled floor.
    const column = [...task.scaffolds.keys()]
      .map((key) => new Vec3(...key.split(",").map(Number)))
      .filter((pos) => pos.offset(0.5, 0, 0.5).xzDistanceTo(task.returnPoint) < 0.8 &&
        pos.y >= Math.floor(task.returnPoint.y) &&
        bot.blockAt(pos)?.type === task.scaffolds.get(plan.key(pos)))
      .sort((a, b) => b.y - a.y)[0];
    if (column && bot.entity.position.y >= column.y + 0.9) {
      await navigate(new goals.GoalBlock(column.x, column.y + 1, column.z), signal);
    }
    while (bot.entity.position.y > task.returnPoint.y + 0.9 && await descendScaffold(signal))
      guard(signal);
    await navigate(new goals.GoalNear(task.returnPoint.x, task.returnPoint.y, task.returnPoint.z, 0.8), signal,
      settings.moveTimeoutMs, task.returnPoint);
    finish("готово", `Добыча выброшена у владельца: ${task.delivered}`);
  }
  const actions = {
    idle: dispatch,
    scan,
    move,
    equip,
    dig,
    farming: farm,
    pickup,
    deposit,
    deliver,
    return: returnToWork,
    explore,
  };
  function enter(name) {
    if (name === "paused") {
      restoreMovement();
      report(true);
      return;
    }
    if (name === "idle") {
      dispatch();
      return;
    }
    if (!task || pending) return;
    const travel = ["deliver", "return", "deposit"].includes(name);
    const forestPickup = task.kind === "forest" && name === "pickup";
    const passage = ["move", "explore"].includes(name) && (task.kind === "mine" || task.tunnel) && task.routeDig;
    bot.pathfinder.setMoveOptions?.({
      allowExcavatedDescent: name === "move" && task.kind === "mine" && task.routeDig,
      excavationWidth: passage ? task.tunnelWidth || settings.tunnelWidth : 0,
      excavationHeight: task.tunnelHeight || settings.tunnelHeight,
      excavationStairWidth: passage ? settings.stairWidth : 0,
      excavationStairHeight: settings.stairHeight,
      ...(travel ? travelMoveOptions() : {
        canDig: !forestPickup && ["move", "pickup", "explore"].includes(name) && task.routeDig,
        canPlace: !forestPickup && Boolean(task.scaffold),
        allow1by1towers: !forestPickup && Boolean(task.scaffold),
        maxDropDown: passage ? 1 : Math.min(2, movementSettings?.maxDropDown ?? 2),
        allowWaterDrop: false,
        allowBucketWaterDrop: false,
      }),
    });
    const generation = revision,
      signal = abort.signal;
    pending = true;
    work = Promise.resolve()
      .then(() => {
        guard(signal);
        return actions[name](signal);
      })
      .catch((error) => {
        if (generation !== revision || disposed) return;
        if (error instanceof Interrupted) {
          requestPause("Движение прервано; восстанавливаю работу", true);
          return;
        }
        if (error instanceof InventoryFull) {
          if (hasStorage()) desired = "deposit";
          else requestPause(`${error.message}; добавьте сундук или освободите инвентарь и продолжите`);
          return;
        }
        if (error instanceof WorkError || ["scan", "deposit", "deliver", "return"].includes(name)) {
          requestPause(error.message, error.resumeOnRecovery);
          return;
        }
        const targetKey =
          target && (target.getDroppedItem ? `item:${target.id}` : plan.key(target.position));
        if (targetKey) task.failed.set(targetKey, (task.failed.get(targetKey) || 0) + 1);
        onStatus(`#${task.id}: пропуск цели (${error.message})`);
        task.lastFailure = error.message;
        desired = "scan";
      })
      .finally(() => {
        pending = false;
        if (pauseRequested) desired = "paused";
        if (!disposed) machine.update();
      });
  }
  const states = Object.fromEntries(
    PHASES.map((name) => [
      name,
      {
        stateName: name,
        active: false,
        onStateEntered: () => enter(name),
      },
    ]),
  );
  const transitions = [];
  for (const parent of PHASES)
    for (const child of PHASES) {
      if (parent === child) continue;
      transitions.push(
        new StateTransition({
          parent: states[parent],
          child: states[child],
          shouldTransition: () => !pending && desired === child,
          name: `${parent}:${child}`,
        }),
      );
    }
  const machine = new NestedStateMachine(transitions, states.idle);
  machine.active = true;
  machine.onStateEntered();
  function tick() {
    if (disposed || storageInspectionPaused) return;
    const ownerEntity = bot.players?.[bot.launcherOwnerName]?.entity;
    rememberOwner(ownerEntity);
    defense.tick();
    if (task && !pauseRequested && bot.health <= settings.minHealth)
      requestPause(`Мало здоровья (${bot.health}); жду восстановления`, bot.health > 0);
    if (task && bot.launcherSurvival?.busy && !pauseRequested)
      requestPause("Еда или аварийное спасение", true);
    if (task && bot.launcherDefendingBow && !pauseRequested) requestPause("Защита от стрел", true);
    if (
      survivalPaused &&
      !bot.launcherSurvival?.busy &&
      !bot.launcherDefendingBow &&
      !defense.busy &&
      !pending &&
      bot.health > settings.minHealth
    )
      resume(false);
    if (!pending) {
      if (machine.activeState === states.idle) dispatch();
      machine.update();
    }
    if (task && !pauseRequested) report();
  }
  function itemDrop(entity) {
    if (!task || picked.has(entity.id)) return;
    const stack = entity.getDroppedItem?.();
    if (!stack) return;
    if (trackedDrops.has(entity.id)) { trackedDrops.set(entity.id, entity); return; }
    let nearest = null, distance = 3;
    for (const site of task.digSites?.values() || []) {
      if (now() - site.time > 5000) continue;
      const fromSite = entity.position.distanceTo(site.position.offset(0.5, 0.5, 0.5));
      if (fromSite <= distance) { nearest = site; distance = fromSite; }
    }
    if (!nearest) return;
    if (nearest.temporary && nearest.name === stack.name) {
      task.recoveredDrops ||= new Set();
      task.recoveredDrops.add(entity.id);
    }
    trackedDrops.set(entity.id, entity);
  }
  function blockPlaced(previous, block) {
    if (
      task && (task.scaffold || travelRouting()) &&
      (task.kind !== "forest" || forestPlacing) &&
      block &&
      previous?.boundingBox === "empty" &&
      (travelRouting() || plan.insideTask(task, block.position)) &&
      bot.pathfinder.currentMove?.toPlace.some((place) => place.vec.equals(block.position))
    )
      task.scaffolds.set(plan.key(block.position), block.type);
  }
  function forestSupportChanged(previous, block) {
    if (task?.kind === "forest" && previous && block && previous.type !== block.type && forestSupport(previous))
      task.scaffolds.delete(plan.key(previous.position));
  }
  function collected(collector, entity) {
    if (!task || collector.id !== bot.entity.id || picked.has(entity.id)) return;
    itemDrop(entity);
    if (
      trackedDrops.has(entity.id) ||
      (task.kind === "collect" &&
        plan.insideTask(task, entity.position) &&
        (!task.item || entity.getDroppedItem?.()?.name === task.item))
    ) {
      const count = entity.getDroppedItem?.()?.count || 1;
      picked.set(entity.id, count);
      trackedDrops.delete(entity.id);
      const failedKey = `item:${entity.id}`;
      if ((task.failed.get(failedKey) || 0) >= settings.maxAttempts) task.missedDrops--;
      task.failed.delete(failedKey);
      if (!task.recoveredDrops?.delete(entity.id)) task.collected += count;
      report();
    }
  }
  function resume(clearFailures = true) {
    if (disposed) throw new Error("Бот отключён");
    if (storageInspectionPaused) throw new Error("Бот проверяет склады; дождитесь завершения или остановите поиск");
    if (pending) throw new Error("Дождитесь остановки текущей операции");
    if (bot.launcherSurvival?.busy) throw new Error("Бот занят едой или спасением");
    if (bot.launcherDefendingBow) throw new Error("Бот защищается от стрел");
    if (defense.busy) throw new Error("Бот защищается или отходит от опасности");
    if (bot.health <= settings.minHealth) throw new Error("Сначала восстановите здоровье");
    revision++;
    abort = new AbortController();
    pauseRequested = false;
    survivalPaused = false;
    pausedReason = "";
    if (task && clearFailures) task.failed.clear();
    if (task) acquireMovement();
    desired = task
      ? task.kind === "deposit"
        ? "deposit"
        : task.kind === "deliver"
          ? task.deliveryPhase || "deliver"
          : "scan"
      : "idle";
    machine.update();
    report(true);
  }
  async function stop() {
    if (!busy() && !movementSettings) return;
    revision++;
    abort.abort();
    pauseRequested = true;
    await defense.stop();
    queue.length = 0;
    deliveryContext = null;
    await halt();
    await work;
    finish("отменено");
    restoreMovement();
    pauseRequested = false;
    survivalPaused = false;
    pausedReason = "";
    abort = new AbortController();
    desired = "idle";
    if (!disposed) machine.update();
  }
  const controller = {
    machine,
    settings,
    configureAim(input) {
      const aim = plan.aimSettings(input, settings);
      Object.assign(settings, aim);
      hooks.onAimChange?.(aim);
      return aim;
    },
    configurePassages(input) {
      Object.assign(settings, plan.passageSettings(input, settings));
      torchAttempt = null;
      return plan.passageSettings(settings);
    },
    configureDefense(input) {
      Object.assign(settings, plan.defenseSettings(input, settings));
      defense.tick();
      return plan.defenseSettings(settings);
    },
    configureStorage(input) {
      const groups = storage.normalizeStorageGroups(input);
      const keys = new Set(groups.flatMap((group) => group.chests.map((point) => `${group.id}:${storage.key(point)}`)));
      for (const key of storageStatus.keys()) if (!keys.has(key)) storageStatus.delete(key);
      settings.storageGroups = groups;
      bot.launcherTraffic?.setWarehouse?.(storagePositions());
      report(true);
      return groups;
    },
    captureChest(value) {
      storagePick = plan.position(value);
      report(true);
      return storagePick;
    },
    get protecting() {
      return !disposed && Boolean(task) && (!pauseRequested || survivalPaused);
    },
    get busy() {
      return busy();
    },
    get status() {
      return status();
    },
    get task() {
      return work;
    },
    async suspendForStorageInspection(reason = "Проверка складов рядом с игроком") {
      if (storageInspectionPaused) throw new Error("Бот уже проверяет склады");
      const previous = task, shouldResume = Boolean(task && !pauseRequested);
      storageInspectionPaused = true;
      if (shouldResume) requestPause(reason, true);
      releaseSite();
      try {
        await defense.stop();
        await halt();
        await work;
        restoreMovement();
      } catch (error) { storageInspectionPaused = false; throw error; }
      return () => {
        storageInspectionPaused = false;
        if (!disposed && task === previous && shouldResume && survivalPaused && pauseRequested &&
            bot.health > settings.minHealth && !bot.launcherSurvival?.busy && !bot.launcherDefendingBow)
          resume(false);
      };
    },
    get retreating() { return defense.retreating; },
    get snapshot() {
      return {
        phase: machine.activeState?.stateName,
        automaticPause: survivalPaused,
        active: taskSummary(task),
        queue: queue.map(taskSummary),
        history: [...history],
        reason: pausedReason,
        selection: selectionSnapshot(),
      };
    },
    validate: (input) => plan.normalizeTask(bot, input, settings),
    enqueue(input) {
      if (disposed) throw new Error("Бот отключён");
      if (queue.length >= settings.maxQueue) throw new Error("Очередь заполнена");
      const spec = plan.normalizeTask(bot, input, settings);
      const entry = {
        ...spec,
        id: nextId++,
        mined: 0,
        collected: 0,
        deposited: 0,
        missedDrops: 0,
        failed: new Map(),
        scaffolds: new Map(),
      };
      queue.push(entry);
      tick();
      report(true);
      return entry.id;
    },
    pause(reason) {
      requestPause(reason || "Пауза владельца");
      void defense.stop();
    },
    resume,
    stop,
    async deliver(owner) {
      if (disposed) throw new Error("Бот отключён");
      if (task?.kind === "deliver") {
        if (
          pauseRequested &&
          !pending &&
          bot.health > settings.minHealth &&
          !bot.launcherSurvival?.busy &&
          !defense.busy &&
          !bot.launcherDefendingBow
        )
          resume(false);
        report(true);
        return task.id;
      }
      const player = owner();
      rememberOwner(player);
      if ((!player || player.isValid === false) && !ownerSeen && !task?.origin)
        throw new Error("Владелец не виден. Подойдите к боту");
      if (!bot.inventory.items().some((item) => !plan.keepItem(bot, item)))
        throw new Error("В инвентаре нет добычи для передачи");
      const paused =
        pauseRequested && !survivalPaused && !/Инвентарь|места для дропа/.test(pausedReason);
      const reason = paused ? pausedReason : "";
      requestPause("Подготовка передачи добычи");
      await defense.stop();
      await halt();
      await work;
      revision++;
      abort = new AbortController();
      const returnPoint = bot.entity.position.clone();
      deliveryContext = { task, paused, reason, drops: [...trackedDrops], picked: [...picked] };
      restoreMovement();
      task = {
        id: nextId++,
        kind: "deliver",
        owner,
        returnPoint,
        mined: 0,
        collected: 0,
        deposited: 0,
        delivered: 0,
        failed: new Map(),
        scaffolds: new Map(),
      };
      target = null;
      lastBlock = null;
      trackedDrops.clear();
      picked.clear();
      pauseRequested = false;
      survivalPaused = false;
      pausedReason = "";
      revision++;
      abort = new AbortController();
      acquireMovement();
      desired = "deliver";
      machine.update();
      report(true);
      return task.id;
    },
    pauseForSurvival() {
      if (task && !pauseRequested) requestPause("Еда или аварийное спасение", true);
    },
    pauseForDefense(reason = "Защита от стрел") {
      if (task && !pauseRequested) requestPause(reason, true);
      else if (task && survivalPaused) { pausedReason = reason; report(true); }
    },
    resumeAfterSurvival() {
      if (
        !storageInspectionPaused &&
        survivalPaused &&
        !pending &&
        !bot.launcherSurvival?.busy &&
        !bot.launcherDefendingBow &&
        !defense.busy &&
        bot.health > settings.minHealth
      )
        resume(false);
    },
    setChest(value) {
      chest = value ? plan.position(value) : null;
      bot.launcherTraffic?.setWarehouse?.(storagePositions());
      report(true);
      return chest;
    },
    setCorner(name, corner, value) {
      if (!/^[\p{L}\p{N}_-]{1,32}$/u.test(name) || ![1, 2].includes(corner))
        throw new Error("area имя 1|2 [x y z]");
      const selection = {
        ...corners.get(name),
        [corner]: plan.position(value || bot.entity.position),
      };
      if (selection[1] && selection[2])
        // Picking a new area may temporarily combine a new corner with an old
        // distant one. Validate the volume when starting work, not while picking.
        areas.set(name, plan.bounds(selection[1], selection[2], Number.MAX_SAFE_INTEGER));
      corners.set(name, selection);
      report(true);
      return areas.get(name) || null;
    },
    getArea(name) {
      const area = areas.get(name);
      if (!area) throw new Error(`Область ${name} не задана двумя углами`);
      return plan.bounds(area.min, area.max, settings.maxAreaVolume);
    },
    get areas() {
      return [...areas.entries()].map(([name, area]) => `${name}: ${area.min} → ${area.max}`);
    },
    remove(id) {
      const index = queue.findIndex((t) => t.id === Number(id));
      if (index < 0) throw new Error("Такой задачи в очереди нет");
      queue.splice(index, 1);
      report(true);
    },
    reorder(id, direction) {
      if (!["up", "down"].includes(direction)) throw new Error("Направление: up или down");
      const index = queue.findIndex((entry) => entry.id === Number(id));
      if (index < 0) throw new Error("Такой задачи в очереди нет");
      const next = index + (direction === "up" ? -1 : 1);
      if (next >= 0 && next < queue.length)
        [queue[index], queue[next]] = [queue[next], queue[index]];
      report(true);
    },
    async cancel(id) {
      if (task?.id !== Number(id)) {
        controller.remove(id);
        return;
      }
      const paused = (pauseRequested && !survivalPaused) || Boolean(deliveryContext?.paused);
      revision++;
      abort.abort();
      pauseRequested = true;
      await defense.stop();
      await halt();
      await work;
      finish("отменено");
      abort = new AbortController();
      pauseRequested = paused;
      survivalPaused = false;
      pausedReason = paused ? "Пауза владельца" : "";
      desired = paused ? "paused" : task ? "scan" : "idle";
      machine.update();
      tick();
      report(true);
    },
    clearQueue() {
      queue.length = 0;
      report(true);
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      crew?.setBeat(null);
      releaseSite();
      await defense.dispose();
      mineIndex.dispose();
      if (bot.dig === routeDig) bot.dig = originalDig;
      if (bot.pathfinder.handlesDigTool === handlesDigTool) delete bot.pathfinder.handlesDigTool;
      if (bot.pathfinder.scaffoldItems === forestPlacementItems) delete bot.pathfinder.scaffoldItems;
      bot.off("physicsTick", tick);
      bot.off("itemDrop", itemDrop);
      bot.off("playerCollect", collected);
      bot.off("blockPlaced", blockPlaced);
      bot.off("blockUpdate", forestSupportChanged);
      await stop();
      clearCancelledOpen();
      machine.onStateExited();
    },
  };
  const mineIndex = createMineIndex(bot);
  const defense = createGatheringDefense(bot, controller, { isOwner: hooks.isOwner, now, onStatus });
  bot.on("physicsTick", tick);
  bot.on("itemDrop", itemDrop);
  bot.on("playerCollect", collected);
  bot.on("blockPlaced", blockPlaced);
  bot.on("blockUpdate", forestSupportChanged);
  crew?.setBeat(() => {
    if (disposed || !bot.entity?.position) return null;
    const active = storageInspectionPaused ? null : task?.kind === "deliver" ? deliveryContext?.task : task;
    const dim = crewTools.dimensionOf(bot);
    if (dim !== floorCursor.dim) {
      // Floors are per dimension: reread them after a portal.
      sharedFloors.clear();
      sharedForestSupports.clear();
      floorCursor = { seq: 0, epoch: floorCursor.epoch, dim };
    }
    return {
      pos: crewPosition(),
      dim,
      scope: active && active.kind !== "deposit" ? crewTools.scopeOf(active) : null,
      target: active && !active.forestSpiral && target?.position && !target.getDroppedItem ? target.position : null,
      keepTargets: Boolean(active?.forestSpiral?.reserved),
      forestSupports: active?.kind === "forest" ? [...active.scaffolds.keys()] : [],
      held: site ? [{ scope: site.scope, key: site.key, x: site.x, y: site.y, z: site.z, cap: site.cap }] : [],
      floors: floorOutbox.splice(0, 512),
      floorSeq: floorCursor.seq,
      floorEpoch: floorCursor.epoch,
    };
  }, (reply) => {
    if (disposed || typeof reply.floorEpoch !== "string") return;
    // A new hub took over: it has no floors yet, so share ours again.
    if (floorCursor.epoch && reply.floorEpoch !== floorCursor.epoch) {
      floorOutbox.length = 0;
      floorOutbox.push(...passageFloors.keys());
    }
    floorCursor = { seq: Number(reply.floorSeq) || 0, epoch: reply.floorEpoch, dim: floorCursor.dim };
    sharedForestSupports = new Set(reply.forestSupports || []);
    for (const key of reply.floors || []) sharedFloors.add(key);
    for (const key of sharedFloors) {
      if (sharedFloors.size <= 40000) break;
      sharedFloors.delete(key);
    }
  });
  bot.launcherGathering = controller;
  bot.launcherTraffic?.setWarehouse?.(storagePositions());
  return controller;
}

module.exports = { createGatheringController, WorkError, Interrupted };
