import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import plan from "./gathering-plan.cjs";
import gathering from "./gathering.cjs";
import { scanMine, createMineIndex } from "./gathering-scan.cjs";
import commands from "./gathering-commands.cjs";
import worker from "./worker.cjs";
import { createCombatController } from "./combat.cjs";
import { key as storageKey } from "./gathering-storage.cjs";
import { NavigationError } from "./pathfinder.cjs";
import fleetCrew from "./fleet-crew.cjs";

const require = createRequire(import.meta.url);
const { Vec3 } = require("vec3");
const mcData = require("minecraft-data");
const blockFactory = require("prismarine-block");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("ore index reuses sections, tracks edits and refreshes reloaded columns", async () => {
  const bot = new EventEmitter();
  const ore = new Map([["2,2,2", 1], ["12,2,2", 1]]);
  let reads = 0;
  const column = { getBlockStateId(pos) { reads++; return ore.get(`${pos.x},${pos.y},${pos.z}`) || 0; } };
  bot.registry = { blocksByName: { diamond_ore: { id: 1 } }, blocksByStateId: [{ id: 0 }, { id: 1 }], version: { ">=": () => true } };
  bot.game = { minY: 0 };
  bot.world = { getColumn: (x, z) => x === 0 && z === 0 ? column : undefined };
  bot.entity = { position: new Vec3(2, 2, 2) };
  bot.blockAt = (pos) => ({ type: ore.get(`${pos.x},${pos.y},${pos.z}`) || 0, position: pos });
  const task = { kind: "mine", origin: new Vec3(2, 2, 2), radius: 3, minY: 0, maxY: 15, names: ["diamond_ore"] };
  const index = createMineIndex(bot);
  const scan = (job = task) => scanMine(bot, job, { index, allowed: (b) => b.type === 1, yieldControl: async () => {} });
  try {
    assert.equal((await scan()).remaining, 1);
    assert.equal(reads, 4096);
    await scan();
    assert.equal(reads, 4096, "rescan does not read the section again");
    const replace = (pos, type) => {
      ore.set(`${pos.x},${pos.y},${pos.z}`, type);
      bot.emit("blockUpdate", null, { type, position: pos });
    };
    replace(new Vec3(2, 2, 2), 0);
    replace(new Vec3(3, 2, 2), 1);
    replace(new Vec3(1, 2, 2), 0); // Ordinary tunnel dig doesn't invalidate ores.
    const changed = await scan();
    assert.deepEqual(changed.candidates.map((b) => b.position.x), [3]);
    assert.equal(reads, 4096);
    assert.equal((await scan({ ...task, radius: 14 })).remaining, 2, "a wider task reuses the full section");
    assert.equal(reads, 4096);
    bot.emit("chunkColumnUnload", new Vec3(0, 0, 0));
    ore.set("4,2,2", 1);
    bot.emit("chunkColumnLoad", new Vec3(0, 0, 0));
    assert.equal((await scan()).remaining, 2);
    assert.equal(reads, 8192);
  } finally { index.dispose(); }
  assert.equal(bot.listenerCount("blockUpdate"), 0);
  assert.equal(bot.listenerCount("chunkColumnLoad"), 0);
});

function fixture(version = "26.1.2", hooks = {}) {
  const bot = new EventEmitter();
  bot.registry = mcData(version);
  const Block = blockFactory(bot.registry);
  const blocks = new Map(),
    items = [],
    events = [],
    progress = [],
    dug = [],
    equipped = [];
  bot.entity = { id: 1, position: new Vec3(0.5, 64, 0.5), yaw: 0, effects: {}, onGround: true };
  bot.health = 20;
  bot.isAlive = true;
  bot.game = { gameMode: "survival" };
  bot.entities = {};
  let slots = 30,
    dropId = 10;
  function block(name, pos) {
    const value = Block.fromStateId(bot.registry.blocksByName[name].defaultState);
    value.position = pos.clone();
    return value;
  }
  function put(name, x, y = 64, z = 0) {
    const value = block(name, new Vec3(x, y, z));
    blocks.set(plan.key(value.position), value);
    return value;
  }
  bot.blockAt = (pos) => blocks.get(plan.key(pos.floored())) || block("air", pos.floored());
  bot.findBlocks = (options) =>
    [...blocks.values()]
      .filter(
        (value) =>
          options.matching.includes(value.type) &&
          value.position.distanceTo(options.point) <= options.maxDistance &&
          (!options.useExtraInfo || options.useExtraInfo(value)),
      )
      .map((value) => value.position)
      .slice(0, options.count);
  bot.inventory = { items: () => items, emptySlotCount: () => slots };
  bot.equip = async (item) => {
    equipped.push(item.name);
    bot.heldItem = item;
  };
  bot.unequip = async () => {
    bot.heldItem = null;
  };
  bot.clearControlStates = () => {};
  bot.stopDigging = () => {};
  bot.canDigBlock = () => true;
  bot.dig = async (value) => {
    dug.push({ name: value.name, position: value.position, hand: bot.heldItem?.name });
    blocks.delete(plan.key(value.position));
    const dropName = value.name.includes("iron_ore") ? "raw_iron" : value.name;
    const entity = {
      id: dropId++,
      position: value.position.offset(0.5, 0.5, 0.5),
      isValid: true,
      getDroppedItem: () => ({
        name: dropName,
        type: bot.registry.itemsByName[dropName]?.id,
        count: 1,
      }),
    };
    bot.entities[entity.id] = entity;
    bot.emit("itemDrop", entity);
  };
  const originalSettings = {
    canDig: true,
    allowExcavatedDescent: false,
    canPlace: true,
    maxDropDown: 3,
    allowWaterDrop: true,
    exclusionAreasBreak: [],
    exclusionAreasPlace: [],
  };
  bot.pathfinder = {
    world: {},
    defaultMoveSettings: { ...originalSettings },
    setMoveOptions(value) {
      Object.assign(this.defaultMoveSettings, value);
    },
    stop: async () => {},
    goto: async (goal) => {
      if (goal.trackedEntity) {
        const entity = goal.trackedEntity;
        const drop = entity.getDroppedItem();
        items.push({ ...drop, count: drop.count });
        slots--;
        bot.emit("playerCollect", bot.entity, entity);
        entity.isValid = false;
        delete bot.entities[entity.id];
      } else if (goal.goals?.length) {
        const next = goal.goals[0];
        bot.entity.position = new Vec3(next.x + 0.5, next.y, next.z + 0.5);
      }
    },
  };
  const work = gathering.createGatheringController(
    bot,
    { dropWaitMs: 0, pickupTimeoutMs: 200, operationTimeoutMs: 500, reserveSlots: 2 },
    { onStatus: (message) => events.push(message), onProgress: (snapshot) => progress.push(snapshot), ...hooks },
  );
  const item = (name, durabilityUsed = 0) => ({
    name,
    type: bot.registry.itemsByName[name].id,
    count: 1,
    durabilityUsed,
    enchants: [],
  });
  return {
    bot,
    work,
    blocks,
    items,
    events,
    progress,
    dug,
    equipped,
    put,
    item,
    originalSettings,
    setSlots: (value) => {
      slots = value;
    },
  };
}
async function until(f, predicate, timeout = 3000) {
  const end = Date.now() + timeout;
  while (!predicate() && Date.now() < end) {
    f.bot.emit("physicsTick");
    await delay(5);
  }
  assert.ok(predicate(), JSON.stringify(f.work.snapshot));
}

test("warehouse queue detail survives periodic work reports instead of becoming a generic deposit status", async t => {
  const f = fixture("26.1.2", { crew: { setBeat() {}, request: async (op, input) =>
    op === "storage" && !input.release ? { allowed: false, ahead: 52, parking: [] } : { ok: true } } });
  t.after(() => f.work.dispose());
  f.items.push({ ...f.item("diamond"), count: 5 });
  f.work.configureStorage([{ id: "queue", name: "Склад", filters: ["#all"], chests: [new Vec3(30, 64, 0)] }]);
  f.work.enqueue({ kind: "deposit" });
  await until(f, () => f.work.status.includes("передо мной 52"));
  await delay(1050);
  f.bot.emit("physicsTick");
  assert.match(f.work.status, /Очередь на разгрузку: передо мной 52/);
  assert.match(f.progress.at(-1).message, /передо мной 52/);
  await f.work.stop();
  assert.doesNotMatch(f.work.status, /передо мной 52/);
});

test("storage inspection holds the same gathering task across physics ticks and resumes it", async t => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.items.push(f.item("iron_pickaxe"));
  f.put("iron_ore", 2);
  const id = f.work.enqueue({ kind: "mine", blocks: "iron", count: 1, radius: 8 });
  const release = await f.work.suspendForStorageInspection();
  for (let i = 0; i < 20; i++) { f.bot.emit("physicsTick"); await delay(2); }
  assert.equal(f.work.snapshot.active.id, id);
  assert.equal(f.work.snapshot.history.length, 0);
  assert.equal(f.work.snapshot.automaticPause, true);
  assert.throws(() => f.work.resume(), /проверяет склады/);
  release();
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.work.snapshot.history[0].id, id);
  assert.equal(f.work.snapshot.history[0].mined, 1);
});

function addWorkCombat(f, settings = {}) {
  const { bot } = f, attacks = [];
  bot.username = "Bot";
  bot.world = { raycast: () => null };
  bot.supportFeature = bot.registry.supportFeature;
  bot.lookAt = async () => {};
  bot.deactivateItem = () => { bot.usingHeldItem = false; };
  bot.activateItem = () => { bot.usingHeldItem = true; };
  bot.swordpvp = { target: null,
    async attack(entity) { this.target = entity; attacks.push(entity.id); },
    stop() { this.target = null; },
  };
  bot.pvp = { target: null, forceStop() { this.target = null; } };
  bot.nearestEntity = (predicate) => Object.values(bot.entities).find(predicate);
  const combat = createCombatController(bot, { enabled: false, reactionMs: 0, ...settings }, { loadPlugins: false });
  bot.launcherCombat = combat;
  const enemy = (id = 2, name = "zombie", username) => {
    const entity = { id, name, username, type: username ? "player" : "mob", isValid: true,
      position: new Vec3(2.5, 64, 0.5), height: 1.8, width: 0.6 };
    bot.entities[id] = entity;
    return entity;
  };
  return { combat, attacks, enemy };
}

test("work defense interrupts equipment, uses the existing melee engine with PvP off and resumes the same queue", async (t) => {
  const f = fixture(), c = addWorkCombat(f);
  t.after(async () => { await f.work.dispose(); c.combat.dispose(); });
  f.put("dirt", 1); f.put("oak_log", 2);
  f.items.push(f.item("iron_axe"));
  let release, equipping = false;
  const equip = f.bot.equip;
  f.bot.equip = async (...args) => { equipping = true; await new Promise((resolve) => { release = resolve; }); await equip(...args); };
  delete f.bot.world;
  const id = f.work.enqueue({ kind: "mine", blocks: "dirt", count: 1 });
  f.work.enqueue({ kind: "forest", count: 1 });
  await until(f, () => equipping);
  f.bot.world = { raycast: () => null };
  const zombie = c.enemy();
  await until(f, () => /Защищаюсь/.test(f.work.snapshot.reason));
  assert.equal(c.attacks.length, 0, "pending gathering equip owns inventory until it settles");
  assert.equal(f.work.snapshot.active.id, id);
  assert.equal(f.work.snapshot.queue.length, 1);
  f.bot.equip = equip; release();
  await until(f, () => c.attacks.length === 1);
  assert.equal(f.dug.length, 0);
  assert.equal(c.combat.workTarget, zombie);
  delete f.bot.world; delete f.bot.entities[zombie.id]; f.bot.emit("entityDead", zombie);
  await until(f, () => f.work.snapshot.history.length === 2);
  assert.deepEqual(f.work.snapshot.history.map((job) => job.outcome), ["готово", "готово"]);
  assert.equal(f.work.snapshot.history[0].id, id);
  for (const [key, value] of Object.entries(f.originalSettings))
    assert.deepEqual(f.bot.pathfinder.defaultMoveSettings[key], value);
});

test("player defense requires an actual attacker and respects its switch and owners", async (t) => {
  const f = fixture(), c = addWorkCombat(f);
  t.after(async () => { await f.work.dispose(); c.combat.dispose(); });
  f.items.push(f.item("iron_axe"));
  f.work.enqueue({ kind: "collect", radius: 16 });
  // Keep the work active without allowing its asynchronous scan to finish.
  const player = c.enemy(2, "player", "Enemy");
  f.work.configureDefense({ defendPlayers: false });
  f.bot.emit("entityHurt", f.bot.entity, player);
  assert.equal(c.combat.workTarget, null, "explicitly disabled player defense stays off");
  f.work.configureDefense({ defendPlayers: true });
  assert.equal(c.combat.workTarget, null, "a nearby player alone is not an attacker");
  f.bot.emit("entityHurt", f.bot.entity);
  assert.equal(c.combat.workTarget, null, "unknown damage does not guess a player");
  f.bot.emit("entityHurt", f.bot.entity, player);
  await until(f, () => c.attacks.length === 1);
  f.work.pause();
  await c.combat.idleTask;
  delete f.bot.entities[player.id];
  await until(f, () => f.work.snapshot.phase === "paused");
  for (let i = 0; i < 10; i++) { f.bot.emit("physicsTick"); await delay(5); }
  assert.equal(f.work.snapshot.reason, "Пауза владельца");
  assert.equal(c.combat.workTarget, null);
});

for (const kind of ["mine", "forest"]) test(`${kind} stops digging to retaliate and resumes after the player's last hit`, async (t) => {
  let time = 1000;
  const f = fixture("26.1.2", { now: () => time }), c = addWorkCombat(f);
  t.after(async () => { await f.work.dispose(); c.combat.dispose(); });
  f.items.push(f.item("iron_axe"), f.item("iron_pickaxe"));
  f.put(kind === "mine" ? "iron_ore" : "oak_log", 2);
  f.put("dirt", 1);
  const dig = f.bot.dig;
  let cancelDig, interrupted = false;
  f.bot.dig = async (...args) => {
    if (!interrupted) await new Promise((_, reject) => { cancelDig = reject; });
    else await dig(...args);
  };
  f.bot.stopDigging = () => {
    if (cancelDig) {
      interrupted = true;
      cancelDig(new Error("Digging aborted"));
      cancelDig = null;
    }
  };
  delete f.bot.world;
  const id = f.work.enqueue({ kind, blocks: "iron_ore", count: 1 });
  f.work.enqueue({ kind: "mine", blocks: "dirt", count: 1 });
  await until(f, () => Boolean(cancelDig));
  f.bot.world = { raycast: () => null };
  const player = c.enemy(2, "player", "Enemy");
  f.bot.emit("entityHurt", f.bot.entity, player);
  assert.equal(interrupted, true, "damage cancels the in-flight dig immediately");
  await until(f, () => c.attacks.length === 1);
  assert.equal(f.dug.length, 0);
  assert.equal(c.combat.workTarget, player);
  assert.equal(f.work.snapshot.active.id, id);
  assert.equal(f.work.snapshot.queue.length, 1);
  time += 2500;
  f.bot.emit("physicsTick");
  assert.equal(c.combat.workTarget, player);
  f.bot.emit("entityHurt", f.bot.entity, player);
  time += 2500;
  f.bot.emit("physicsTick");
  assert.equal(c.combat.workTarget, player, "another hit extends retaliation");
  // Leave the player alive and nearby while the bot finishes both jobs.
  delete f.bot.world;
  time += 501;
  await until(f, () => f.work.snapshot.history.length === 2);
  assert.equal(c.combat.workTarget, null);
  assert.equal(f.bot.swordpvp.target, null);
  assert.equal(c.attacks.length, 1, "proximity does not restart the duel");
  assert.equal(f.bot.entities[player.id], player);
  assert.equal(f.work.snapshot.history[0].id, id);
  assert.deepEqual(f.work.snapshot.history.map((job) => job.outcome), ["готово", "готово"]);
});

test("a confirmed mob attack pauses mining through cover and keeps fighting until the mob dies", async (t) => {
  let time = 1000;
  const f = fixture("26.1.2", { now: () => time }), c = addWorkCombat(f);
  t.after(async () => { await f.work.dispose(); c.combat.dispose(); });
  f.items.push(f.item("iron_axe"));
  f.put("oak_log", 2);
  const id = f.work.enqueue({ kind: "forest", count: 1 });
  const mob = c.enemy(2, "enderman");
  f.bot.world = { raycast: () => ({}) };
  f.bot.emit("entityHurt", f.bot.entity, mob);
  assert.match(f.work.snapshot.reason, /Защищаюсь/);
  await until(f, () => c.attacks.length === 1);
  time += 20000;
  f.bot.emit("physicsTick");
  assert.equal(c.combat.workTarget, mob, "mobs do not use the player's ceasefire timeout");
  assert.equal(f.dug.length, 0);
  delete f.bot.world;
  delete f.bot.entities[mob.id];
  f.bot.emit("entityDead", mob);
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.work.snapshot.history[0].id, id);
  assert.equal(f.work.snapshot.history[0].outcome, "готово");
});

test("player retaliation expires while the interrupted gathering equip is still pending", async (t) => {
  let time = 1000;
  const f = fixture("26.1.2", { now: () => time }), c = addWorkCombat(f);
  t.after(async () => { await f.work.dispose(); c.combat.dispose(); });
  f.items.push(f.item("iron_axe"));
  f.put("dirt", 1);
  const equip = f.bot.equip;
  let release;
  f.bot.equip = async (...args) => {
    await new Promise((resolve) => { release = resolve; });
    await equip(...args);
  };
  delete f.bot.world;
  f.work.enqueue({ kind: "mine", blocks: "dirt", count: 1 });
  await until(f, () => Boolean(release));
  f.bot.world = { raycast: () => null };
  const player = c.enemy(2, "player", "Enemy");
  f.bot.emit("entityHurt", f.bot.entity, player);
  assert.match(f.work.snapshot.reason, /Защищаюсь/);
  time += 3001;
  f.bot.emit("physicsTick");
  delete f.bot.world;
  f.bot.equip = equip;
  release();
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(c.attacks.length, 0, "a late equip cannot start an expired duel");
  assert.equal(c.combat.workTarget, null);
  assert.equal(f.work.snapshot.history[0].outcome, "готово");
});

test("legacy damage can precede the attacker's swing animation", async (t) => {
  let time = 1000;
  const f = fixture("1.8.8", { now: () => time }), c = addWorkCombat(f);
  t.after(async () => { await f.work.dispose(); c.combat.dispose(); });
  f.items.push(f.item("iron_axe"));
  f.work.configureDefense({ defendPlayers: true });
  f.work.enqueue({ kind: "collect" });
  const player = c.enemy(2, "player", "Enemy");
  player.yaw = Math.PI / 2; player.pitch = -0.3;
  f.bot.emit("entityHurt", f.bot.entity);
  assert.equal(c.combat.workTarget, null);
  time += 50;
  f.bot.emit("entitySwingArm", player);
  await until(f, () => c.attacks.length === 1);
  assert.equal(c.combat.workTarget, player);
  time += 50;
  f.bot.emit("entityHurt", f.bot.entity);
  delete f.bot.world;
  time += 2951;
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(c.combat.workTarget, null, "the same swing cannot attribute later environmental damage");
});

test("legacy damage does not attribute a swing outside the damage window", async (t) => {
  let time = 1000;
  const f = fixture("1.8.8", { now: () => time }), c = addWorkCombat(f);
  t.after(async () => { await f.work.dispose(); c.combat.dispose(); });
  f.items.push(f.item("iron_axe"));
  f.work.enqueue({ kind: "collect" });
  const player = c.enemy(2, "player", "Enemy");
  player.yaw = Math.PI / 2; player.pitch = -0.3;
  f.bot.emit("entityHurt", f.bot.entity);
  time += 501;
  f.bot.emit("entitySwingArm", player);
  await f.work.task;
  assert.equal(c.combat.workTarget, null);
  assert.equal(f.work.snapshot.reason, "");
});

test("creeper and low-health defense retreat on safe terrain without digging and restore movement", async (t) => {
  for (const lowHealth of [false, true]) {
    const f = fixture(), c = addWorkCombat(f);
    t.after(async () => { await f.work.dispose(); c.combat.dispose(); });
    f.items.push(f.item("iron_axe"));
    for (let x = -8; x <= 8; x++) for (let z = -8; z <= 8; z++) f.put("stone", x, 63, z);
    // A lava floor must never be chosen as an escape destination.
    f.put("lava", -6, 63, 0);
    const enemy = c.enemy(2, lowHealth ? "zombie" : "creeper");
    if (lowHealth) f.bot.health = 6;
    const moves = [];
    f.bot.pathfinder.goto = async (goal) => {
      moves.push(goal);
      assert.equal(f.bot.pathfinder.defaultMoveSettings.canDig, false);
      assert.equal(f.bot.pathfinder.defaultMoveSettings.canPlace, false);
      assert.equal(f.bot.blockAt(new Vec3(goal.x, goal.y - 1, goal.z)).name, "stone");
      f.bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
    };
    f.work.enqueue({ kind: "collect", radius: 16 });
    await until(f, () => moves.length > 0);
    assert.equal(c.attacks.length, 0);
    assert.ok(f.bot.entity.position.distanceTo(enemy.position) > 6);
    delete f.bot.entities[enemy.id]; f.bot.emit("entityDead", enemy);
    f.bot.health = 20;
    await until(f, () => f.work.snapshot.history.length === 1);
    for (const [key, value] of Object.entries(f.originalSettings))
      assert.deepEqual(f.bot.pathfinder.defaultMoveSettings[key], value);
  }
});

test("gathering defense settings apply atomically through local commands", async (t) => {
  const f = fixture(); t.after(() => f.work.dispose());
  const hooks = { prepare: async () => assert.fail("configuration must not cancel a job"), reply: () => {} };
  await commands.handleGatheringCommand(f.bot, f.work, "work", ["defense", "off", "on", "off"], hooks);
  assert.deepEqual(plan.defenseSettings(f.work.settings), { defendMobs: false, defendPlayers: true, defendArrows: false });
  await assert.rejects(commands.handleGatheringCommand(f.bot, f.work, "work", ["defense", "on", "bad", "on"], hooks));
  assert.equal(f.work.settings.defendMobs, false);
});

test("owner damage is ignored and legacy player damage needs an unambiguous aimed swing", async (t) => {
  const f = fixture("1.8.8", { isOwner: (name) => name === "Owner" }), c = addWorkCombat(f);
  t.after(async () => { await f.work.dispose(); c.combat.dispose(); });
  f.items.push(f.item("iron_axe"));
  f.work.configureDefense({ defendPlayers: true });
  f.work.enqueue({ kind: "collect", radius: 16 });
  const owner = c.enemy(3, "player", "Owner");
  f.bot.emit("entityHurt", f.bot.entity, owner);
  assert.equal(c.combat.workTarget, null);
  assert.equal(f.work.snapshot.reason, "");
  const attacker = c.enemy(2, "player", "Enemy");
  attacker.yaw = Math.PI / 2; attacker.pitch = -0.3;
  f.bot.emit("entitySwingArm", attacker);
  f.bot.emit("entityHurt", f.bot.entity);
  await until(f, () => c.attacks.length === 1);
  assert.equal(c.combat.workTarget, attacker);
});

test("work-only bow protection raises the existing shield with PvP disabled and clears after the threat", async (t) => {
  const f = fixture(), c = addWorkCombat(f);
  t.after(async () => { await f.work.dispose(); c.combat.dispose(); });
  f.items.push(f.item("shield"));
  f.work.enqueue({ kind: "collect", radius: 16 });
  const archer = c.enemy(2, "player", "Enemy");
  archer.position.x = 10.5; archer.yaw = Math.PI / 2; archer.pitch = 0;
  archer.heldItem = { name: "bow" };
  archer.metadata = [];
  const index = f.bot.registry.entitiesByName.player.metadataKeys.indexOf("living_entity_flags");
  archer.metadata[index] = 1;
  f.bot.emit("entityUpdate", archer);
  await until(f, () => f.bot.launcherDefendingBow === true);
  await c.combat.idleTask;
  assert.equal(f.bot.usingHeldItem, true);
  assert.equal(c.attacks.length, 0, "shielding does not attack a peaceful player");
  delete f.bot.entities[archer.id]; f.bot.emit("entityGone", archer);
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.bot.launcherDefendingBow, false);
  assert.equal(c.combat.workTarget, null);
});

for (const lateReply of [true, false]) test(`cancelled chest opening cannot consume or close a retry window (late reply ${lateReply})`, async (t) => {
  const f = fixture(); t.after(() => f.work.dispose());
  const chest = f.put("chest", 1);
  f.work.setChest(chest.position);
  f.items.push({ ...f.item("cobblestone"), count: 16 });
  let opens = 0, closes = 0;
  function window() {
    return { type: "minecraft:chest",
      close() { closes++; f.bot.currentWindow = null; },
      async deposit(_type, _metadata, count) { assert.equal(count, 16); f.items.length = 0; f.setSlots(30); },
    };
  }
  f.bot.activateBlock = async () => {
    if (++opens === 2) {
      const next = window(); f.bot.currentWindow = next;
      f.bot.emit("windowOpen", next);
    }
  };
  const id = f.work.enqueue({ kind: "deposit" });
  await until(f, () => opens === 1);
  f.work.pause(); await f.work.task;
  if (lateReply) {
    const late = window(); f.bot.currentWindow = late;
    f.bot.emit("windowOpen", late);
    assert.equal(f.bot.currentWindow, null);
  }
  f.work.resume();
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.work.snapshot.history[0].id, id);
  assert.equal(f.work.snapshot.history[0].deposited, 16);
  assert.equal(closes, lateReply ? 2 : 1);
  assert.equal(f.bot.listenerCount("windowOpen"), 0);
});

function setupStorage(f, specs) {
  const stores = new Map(), transfers = [];
  for (const [x, slots] of specs) {
    const block = f.put("chest", x);
    stores.set(storageKey(block.position), { slots, position: block.position, opened: 0, closed: 0 });
  }
  f.bot.pathfinder.goto = async (goal) => { f.bot.entity.position = new Vec3(goal.x - 2, goal.y - 0.5, goal.z); };
  function take(type, amount) {
    for (let index = 0; index < f.items.length && amount; index++) {
      const item = f.items[index]; if (item.type !== type) continue;
      const count = Math.min(amount, item.count); item.count -= count; amount -= count;
      if (!item.count) { f.items.splice(index--, 1); f.setSlots(20); }
    }
    assert.equal(amount, 0, "does not request more than the inventory contains");
  }
  f.bot.openContainer = async (block) => {
    const store = stores.get(storageKey(block.position)); store.opened++;
    const window = { slots: store.slots, inventoryStart: store.slots.length, type: "minecraft:chest",
      close() { store.closed++; f.bot.currentWindow = null; },
      async deposit(type, _metadata, count) {
        const source = f.items.find((item) => item.type === type);
        transfers.push({ x: block.position.x, name: source.name, count });
        let remaining = count;
        for (let index = 0; index < store.slots.length && remaining; index++) {
          const item = store.slots[index];
          if (item && item.type !== type) continue;
          const size = f.bot.registry.itemsByName[source.name].stackSize;
          const amount = Math.min(remaining, size - (item?.count || 0));
          if (!amount) continue;
          store.slots[index] = { ...source, count: (item?.count || 0) + amount };
          remaining -= amount;
        }
        assert.equal(remaining, 0, "transfer amount respects container capacity");
        take(type, count);
      },
    };
    f.bot.currentWindow = window;
    return window;
  };
  return { stores, transfers };
}

test("grouped storage splits a stack over full and free chests, sorts resources and retains unmatched loot", async (t) => {
  const f = fixture(); t.after(() => f.work.dispose());
  const log = f.item("oak_log"), stone = f.item("stone");
  const s = setupStorage(f, [[2, [{ ...log, count: 60 }, ...Array(26).fill({ ...stone, count: 64 })]], [5, Array(27).fill(null)], [8, Array(27).fill(null)]]);
  f.items.push({ ...log, count: 64 }, { ...log, count: 16 }, { ...f.item("raw_iron"), count: 12 },
    { ...f.item("diamond"), count: 5 }, f.item("iron_pickaxe"), f.item("bread"));
  f.work.configureStorage([
    { id: "wood", name: "Древесина", filters: ["#wood"], chests: [{ x: 2, y: 64, z: 0 }, { x: 5, y: 64, z: 0 }] },
    { id: "iron", name: "Железо", filters: ["iron_ore"], chests: [{ x: 8, y: 64, z: 0 }] },
  ]);
  f.work.enqueue({ kind: "deposit" });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.deepEqual(s.transfers.map(({ x, name, count }) => [x, name, count]), [[2, "oak_log", 4], [5, "oak_log", 60], [5, "oak_log", 16], [8, "raw_iron", 12]]);
  assert.equal(f.work.snapshot.history[0].deposited, 92);
  assert.deepEqual(f.items.map((item) => item.name), ["diamond", "iron_pickaxe", "bread"]);
  assert.match(f.work.snapshot.history[0].reason, /5 предметов/);
  assert.equal(f.work.snapshot.selection.storageStatus["wood:2,64,0"].state, "full");
  assert.equal([...s.stores.values()].every((store) => store.opened === store.closed), true);
});

test("a resolved deposit without moved items is retried and never reported as unloading", async t => {
  const f = fixture(); t.after(() => f.work.dispose());
  setupStorage(f, [[2, Array(27).fill(null)]]);
  f.items.push({ ...f.item("diamond"), count: 5 });
  const open = f.bot.openContainer;
  let attempts = 0;
  f.bot.openContainer = async block => {
    const window = await open(block);
    window.deposit = async () => { attempts++; };
    return window;
  };
  f.work.configureStorage([{ id: "gems", name: "Алмазы", filters: ["diamond"], chests: [{ x: 2, y: 64, z: 0 }] }]);
  f.work.enqueue({ kind: "deposit" });
  await until(f, () => f.work.snapshot.phase === "paused");
  assert.equal(attempts, 2);
  assert.equal(f.work.snapshot.active.deposited, 0);
  assert.equal(f.items[0].count, 5);
  assert.match(f.work.snapshot.reason, /не подтвердил передачу/);
});

test("partial transfers are counted once and only the remaining items are retried", async t => {
  const f = fixture(); t.after(() => f.work.dispose());
  const s = setupStorage(f, [[2, Array(27).fill(null)]]);
  f.items.push({ ...f.item("diamond"), count: 5 });
  const open = f.bot.openContainer;
  let first = true;
  f.bot.openContainer = async block => {
    const window = await open(block), deposit = window.deposit;
    window.deposit = async (type, metadata, count) => {
      await deposit(type, metadata, first ? 2 : count);
      first = false;
    };
    return window;
  };
  f.work.configureStorage([{ id: "gems", name: "Алмазы", filters: ["diamond"], chests: [{ x: 2, y: 64, z: 0 }] }]);
  f.work.enqueue({ kind: "deposit" });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.deepEqual(s.transfers.map(t => t.count), [2, 3]);
  assert.equal(f.work.snapshot.history[0].deposited, 5);
});

test("a missing chest falls through to the next destination in its group; configuration errors preserve the old groups", async (t) => {
  const f = fixture(); t.after(() => f.work.dispose());
  const s = setupStorage(f, [[5, Array(27).fill(null)]]);
  f.items.push({ ...f.item("diamond"), count: 5 });
  const groups = [{ id: "gems", name: "Алмазы", filters: ["diamond"], chests: [{ x: 2, y: 64, z: 0 }, { x: 5, y: 64, z: 0 }] }];
  f.work.configureStorage(groups);
  assert.throws(() => f.work.configureStorage([{ ...groups[0], filters: ["#wrong"] }]), /фильтр/);
  assert.equal(f.work.settings.storageGroups[0].name, "Алмазы");
  f.work.enqueue({ kind: "deposit" });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(s.transfers[0].x, 5);
  assert.equal(f.work.snapshot.selection.storageStatus["gems:2,64,0"].state, "unavailable");
});

test("a saved chest outside loaded chunks is approached before its container block is checked", async (t) => {
  const f = fixture(); t.after(() => f.work.dispose());
  const s = setupStorage(f, [[5, Array(27).fill(null)]]);
  f.items.push({ ...f.item("diamond"), count: 5 });
  let loaded = false, moves = 0;
  const blockAt = f.bot.blockAt, navigate = f.bot.pathfinder.goto;
  f.bot.blockAt = (point) => point.x === 5 && !loaded ? null : blockAt(point);
  f.bot.pathfinder.goto = async (goal) => { loaded = true; moves++; await navigate(goal); };
  f.work.configureStorage([{ id: "gems", name: "Алмазы", filters: ["diamond"], chests: [{ x: 5, y: 64, z: 0 }] }]);
  f.work.enqueue({ kind: "deposit" });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(moves, 1, "loading the chest already puts it in reach; no redundant approach is needed");
  assert.equal(s.transfers[0].count, 5);
});

test("a full resource group pauses without sending its loot to the general chest", async (t) => {
  const f = fixture(); t.after(() => f.work.dispose());
  const s = setupStorage(f, [[2, Array(27).fill({ ...f.item("stone"), count: 64 })], [5, Array(27).fill(null)]]);
  f.items.push({ ...f.item("oak_log"), count: 20 });
  f.work.configureStorage([
    { id: "general", name: "Остальное", filters: ["#all"], chests: [{ x: 5, y: 64, z: 0 }] },
    { id: "wood", name: "Древесина", filters: ["#wood"], chests: [{ x: 2, y: 64, z: 0 }] },
  ]);
  f.work.enqueue({ kind: "deposit" });
  await until(f, () => f.work.snapshot.phase === "paused");
  assert.match(f.work.snapshot.reason, /Древесина: 20/);
  assert.equal(s.transfers.length, 0);
  assert.equal(s.stores.get("5,64,0").opened, 0);
  assert.equal(f.items[0].count, 20);
  assert.match(f.work.snapshot.reason, /нет места; освободите/);
});

test("an unreachable loaded chest reports the route failure instead of claiming that it is full", async (t) => {
  const f = fixture(); t.after(() => f.work.dispose());
  const s = setupStorage(f, [[2, Array(27).fill(null)]]);
  f.bot.entity.position.y = 14;
  f.items.push({ ...f.item("diamond"), count: 5 });
  const routes = [];
  f.bot.pathfinder.goto = async (goal) => {
    routes.push(goal.constructor.name.replace(/^_/, ""));
    throw new NavigationError("noPath", "Pathfinding failed: noPath");
  };
  f.work.configureStorage([{ id: "gems", name: "Руда", filters: ["#ores"], chests: [{ x: 2, y: 64, z: 0 }] }]);
  f.work.enqueue({ kind: "deposit" });
  await until(f, () => f.work.snapshot.phase === "paused");
  assert.deepEqual(routes, ["GoalNear", "GoalNear"], "both walking and excavation route to the chest's level before looking at its face");
  assert.match(f.work.snapshot.reason, /Руда: 5 предметов.*сундуки недоступны.*2,64,0: Pathfinding failed: noPath/);
  assert.doesNotMatch(f.work.snapshot.reason, /освободите|нет места/i);
  assert.equal(s.stores.get("2,64,0").opened, 0);
  assert.equal(f.items[0].count, 5);
});

test("an owner pause prevents a recovery retry from starting another storage route", async (t) => {
  let current;
  const f = fixture("1.20.4", { onStatus: (message) => {
    if (message.includes("Путь прервался")) current.work.pause();
  } });
  current = f;
  t.after(() => f.work.dispose());
  const s = setupStorage(f, [[5, Array(27).fill(null)]]);
  f.items.push({ ...f.item("diamond"), count: 5 });
  let attempts = 0;
  f.bot.pathfinder.goto = async () => { attempts++; throw new NavigationError("recovery", "Too many failures, exiting performing."); };
  f.work.configureStorage([{ id: "gems", name: "Руда", filters: ["#ores"], chests: [{ x: 5, y: 64, z: 0 }] }]);
  f.work.enqueue({ kind: "deposit" });
  await until(f, () => f.work.snapshot.phase === "paused");
  await f.work.task;
  assert.equal(attempts, 1);
  assert.equal(s.stores.get("5,64,0").opened, 0);
  assert.equal(f.items[0].count, 5);
  assert.deepEqual(f.bot.pathfinder.defaultMoveSettings.exclusionAreasBreak, []);
});

test("storage does not retry an unrelated failure merely because its message resembles a navigation error", async (t) => {
  const f = fixture(); t.after(() => f.work.dispose());
  const s = setupStorage(f, [[5, Array(27).fill(null)]]);
  f.items.push({ ...f.item("diamond"), count: 5 });
  let attempts = 0;
  f.bot.pathfinder.goto = async () => { attempts++; throw new Error("Too many failures, exiting performing."); };
  f.work.configureStorage([{ id: "gems", name: "Руда", filters: ["#ores"], chests: [{ x: 5, y: 64, z: 0 }] }]);
  f.work.enqueue({ kind: "deposit" });
  await until(f, () => f.work.snapshot.phase === "paused");
  assert.equal(attempts, 1);
  assert.equal(s.stores.get("5,64,0").opened, 0);
  assert.equal(f.items[0].count, 5);
  assert.match(f.work.snapshot.reason, /Too many failures/);
});

test("an inventory filled during route excavation unloads and resumes the same ore job", async (t) => {
  const f = fixture(); t.after(() => f.work.dispose());
  const pickup = f.bot.pathfinder.goto;
  const s = setupStorage(f, [[5, Array(27).fill(null)]]);
  f.items.push(f.item("iron_pickaxe"));
  const ore = f.put("diamond_ore", 2), obstruction = f.put("stone", 1, 65);
  const navigate = f.bot.pathfinder.goto;
  let filled = false;
  f.bot.canSeeBlock = () => filled;
  f.bot.pathfinder.goto = async (goal) => {
    if (goal.trackedEntity) return pickup(goal);
    if (!filled && goal.constructor.name === "GoalMiningApproach") {
      filled = true; f.items.push({ ...f.item("cobblestone"), count: 64 }); f.setSlots(2);
      await f.bot.dig(obstruction, true, "raycast");
    }
    await navigate(goal);
  };
  f.work.configureStorage([{ id: "all", name: "Всё", filters: ["#all"], chests: [{ x: 5, y: 64, z: 0 }] }]);
  f.work.enqueue({ kind: "mine", blocks: "diamond", count: 1 });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.work.snapshot.history[0].mined, 1);
  assert.equal(f.work.snapshot.history[0].deposited, 64);
  assert.equal(f.work.snapshot.history[0].outcome, "готово");
  assert.equal(s.transfers[0].name, "cobblestone");
  assert.equal(f.bot.blockAt(ore.position).name, "air");
  assert.equal(f.progress.some(snapshot => snapshot.phase === "paused"), false);
});

test("an unresponsive chest opening times out locally and does not cancel the next chest in the group", async (t) => {
  const f = fixture(); t.after(() => f.work.dispose());
  const s = setupStorage(f, [[2, Array(27).fill(null)], [5, Array(27).fill(null)]]);
  f.items.push({ ...f.item("diamond"), count: 5 });
  f.work.settings.operationTimeoutMs = 80;
  const open = f.bot.openContainer;
  f.bot.activateBlock = async (block) => {
    if (block.position.x === 5) {
      const window = await open(block);
      f.bot.emit("windowOpen", window);
    }
  };
  f.work.configureStorage([{ id: "gems", name: "Алмазы", filters: ["diamond"], chests: [{ x: 2, y: 64, z: 0 }, { x: 5, y: 64, z: 0 }] }]);
  f.work.enqueue({ kind: "deposit" });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(s.transfers[0].x, 5);
  assert.equal(f.work.snapshot.selection.storageStatus["gems:2,64,0"].state, "unavailable");
  assert.equal(f.bot.listenerCount("windowOpen"), 0);
});

test("inventory-full mining automatically uses configured storage groups and then resumes the ore job", async (t) => {
  const f = fixture(); t.after(() => f.work.dispose());
  const s = setupStorage(f, [[5, Array(27).fill(null)]]);
  f.items.push({ ...f.item("raw_iron"), count: 64 }, f.item("iron_pickaxe"));
  f.put("iron_ore", 1);
  f.setSlots(2);
  f.work.configureStorage([{ id: "iron", name: "Железо", filters: ["iron"], chests: [{ x: 5, y: 64, z: 0 }] }]);
  const navigate = f.bot.pathfinder.goto;
  f.bot.pathfinder.goto = async (goal) => {
    if (goal.trackedEntity) {
      const entity = goal.trackedEntity;
      f.items.push({ ...entity.getDroppedItem() });
      f.bot.emit("playerCollect", f.bot.entity, entity);
      entity.isValid = false; delete f.bot.entities[entity.id];
    } else await navigate(goal);
  };
  f.work.enqueue({ kind: "mine", blocks: "iron", count: 1 });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(s.transfers[0].name, "raw_iron");
  assert.equal(f.work.snapshot.history[0].deposited, 64);
  assert.equal(f.work.snapshot.history[0].mined, 1);
  assert.equal(f.work.snapshot.history[0].collected, 1);
});

test("pausing during a container transfer waits for its clicks before closing and credits the deposited items", async (t) => {
  const f = fixture(); t.after(() => f.work.dispose());
  const chest = f.put("chest", 1); f.work.setChest(chest.position);
  f.items.push({ ...f.item("diamond"), count: 5 });
  let release, started = false, closed = false;
  f.bot.openContainer = async () => ({ close() { closed = true; }, async deposit() {
    started = true; await new Promise((resolve) => { release = resolve; });
    assert.equal(closed, false); f.items.length = 0;
  } });
  f.work.enqueue({ kind: "deposit" });
  await until(f, () => started);
  f.work.pause(); await delay(10);
  assert.equal(closed, false);
  release(); await f.work.task;
  assert.equal(closed, true);
  assert.equal(f.work.snapshot.active.deposited, 5);
  f.work.resume();
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.work.snapshot.history[0].deposited, 5);
});

test("picking a chest for a saved group keeps the legacy chest and existing group definitions intact", async (t) => {
  const f = fixture(); t.after(() => f.work.dispose());
  f.work.setChest({ x: 5, y: 64, z: 0 });
  const groups = [{ id: "wood", name: "Древесина", filters: ["#wood"], chests: [{ x: 1, y: 64, z: 0 }] }];
  f.work.configureStorage(groups);
  const target = f.put("barrel", 2);
  f.bot.world = { raycast: () => target };
  const owner = { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0, isValid: true };
  await commands.handleGatheringCommand(f.bot, f.work, "stash", ["pick"], { owner: () => owner, reply: () => {}, prepare: async () => assert.fail("selection must not cancel work") });
  assert.equal(f.work.snapshot.selection.chest.x, 5);
  assert.deepEqual(f.work.snapshot.selection.storagePick, target.position);
  assert.deepEqual(f.work.settings.storageGroups[0].chests, groups[0].chests);
});

for (const kind of ["mine", "forest", "quarry"]) test(`${kind} collects its own drop after it falls beyond the task bounds`, async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  const name = kind === "forest" ? "oak_log" : "diamond_ore";
  f.put(name, 1);
  f.items.push(f.item("iron_pickaxe"));
  const dig = f.bot.dig;
  f.bot.dig = async (...args) => {
    await dig(...args);
    const entity = Object.values(f.bot.entities).at(-1);
    entity.position = new Vec3(3, 62, 0.5);
  };
  f.work.enqueue({ kind, blocks: "diamond", count: 1, radius: 1, scaffold: false,
    ...(kind === "quarry" ? { area: { min: new Vec3(1, 64, 0), max: new Vec3(1, 64, 0) } } : {}) });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.work.snapshot.history[0].collected, 1);
  assert.equal(f.work.snapshot.history[0].outcome, "готово");
});

test("the last delayed drop is awaited even when earlier drops are already tracked", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.work.settings.dropWaitMs = 120;
  f.put("oak_log", 1);
  f.put("oak_log", 1, 65);
  const dig = f.bot.dig;
  f.bot.dig = async (block, ...args) => {
    await dig(block, ...args);
    if (block.position.y === 65) {
      const entity = Object.values(f.bot.entities).at(-1);
      // Simulate spawn metadata arriving after the server's block update.
      delete f.bot.entities[entity.id];
      const droppedItem = entity.getDroppedItem;
      entity.getDroppedItem = () => null;
      setTimeout(() => {
        entity.getDroppedItem = droppedItem;
        f.bot.entities[entity.id] = entity;
        f.bot.emit("itemDrop", entity);
      }, 80);
    }
  };
  f.work.enqueue({ kind: "forest", count: 2, scaffold: false });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.work.snapshot.history[0].collected, 2);
});

test("live drop reconciliation recovers missing itemDrop events and retries transient noPath", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.put("oak_log", 1);
  const emit = f.bot.emit.bind(f.bot);
  f.bot.emit = (name, ...args) => name === "itemDrop" ? false : emit(name, ...args);
  const goto = f.bot.pathfinder.goto;
  let attempts = 0;
  f.bot.pathfinder.goto = async goal => {
    if (goal.trackedEntity && ++attempts === 1) throw new NavigationError("noPath", "Pathfinding failed: noPath");
    return goto(goal);
  };
  f.work.enqueue({ kind: "forest", count: 0, scaffold: false });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(attempts, 2);
  assert.equal(f.work.snapshot.history[0].collected, 1);
  assert.equal(f.work.snapshot.history[0].missedDrops, 0);
  assert.equal(f.work.snapshot.history[0].outcome, "готово");
});

test("pickup reaches the item's horizontal cell and allows collection above the feet", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  const entity = { id: 90, position: new Vec3(3.5, 65.4, 0.5), isValid: true,
    getDroppedItem: () => ({ name: "diamond", count: 2 }) };
  f.bot.entities[entity.id] = entity;
  const goto = f.bot.pathfinder.goto;
  f.bot.pathfinder.goto = async goal => {
    if (goal.trackedEntity) {
      assert.equal(goal.isEnd({ exitPos: new Vec3(2.5, 64, 0.5) }), false);
      assert.equal(goal.isEnd({ exitPos: new Vec3(3.5, 64, 0.5) }), true);
      assert.equal(goal.isEnd({ exitPos: new Vec3(3.5, 62, 0.5) }), false);
    }
    return goto(goal);
  };
  f.work.enqueue({ kind: "collect", item: "diamond" });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.work.snapshot.history[0].collected, 2);
});

test("pickup repositions after reaching a stance where the server did not collect", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  const drop = { id: 91, position: new Vec3(4.5, 64.2, 0.5), isValid: true,
    getDroppedItem: () => ({ name: "diamond", count: 2 }) };
  f.bot.entities[drop.id] = drop;
  const initial = new Vec3(4.5, 64, 0.5), side = initial.offset(1, 0, 1);
  const goals = [];
  const goto = f.bot.pathfinder.goto;
  f.bot.pathfinder.goto = async (goal) => {
    goals.push(goal);
    if (goals.length === 1) { f.bot.entity.position = initial; return; }
    f.bot.entity.position = side;
    return goto(goal);
  };
  f.work.enqueue({ kind: "collect", item: "diamond" });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(goals.length, 2);
  assert.equal(goals[0].isEnd({ exitPos: initial }), true);
  assert.equal(goals[1].isEnd({ exitPos: initial }), false);
  assert.equal(goals[1].isEnd({ exitPos: side }), true);
  assert.equal(goals[1].isEnd({ exitPos: side.offset(0, 1, 0) }), false);
  assert.equal(goals[1].isEnd({ exitPos: side.offset(0, -2, 0) }), false);
  assert.equal(f.work.snapshot.history[0].collected, 2);
});

for (const kind of ["collect", "mine", "quarry"]) test(`${kind} pickup preserves route permissions when seeking another stance`, async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.bot.pathfinder.defaultMoveSettings.allowParkour = true;
  const target = f.put("dirt", 3);
  if (kind === "collect") {
    const drop = { id: 92, position: target.position.offset(0.5, 0.1, 0.5), isValid: true,
      getDroppedItem: () => ({ name: "dirt", count: 1 }) };
    f.bot.entities[drop.id] = drop;
  }
  const passes = [];
  const goto = f.bot.pathfinder.goto;
  f.bot.pathfinder.goto = async (goal) => {
    if (goal.trackedEntity) {
      const { canDig, canPlace, allowParkour } = f.bot.pathfinder.defaultMoveSettings;
      passes.push({ canDig, canPlace, allowParkour });
      if (passes.length <= (kind === "mine" ? 2 : 1)) throw new NavigationError("noPath", "No direct pickup path");
    }
    return goto(goal);
  };
  f.work.enqueue({ kind, blocks: "dirt", count: 1, ...(kind === "quarry" &&
    { area: { min: target.position, max: target.position } }) });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.deepEqual(passes, [
    { canDig: kind === "mine", canPlace: false, allowParkour: kind === "mine" },
    ...(kind === "mine" ? [{ canDig: false, canPlace: false, allowParkour: true }] : []),
    { canDig: false, canPlace: false, allowParkour: true },
  ]);
  assert.equal(f.work.snapshot.history[0].collected, 1);
  assert.equal(f.work.snapshot.history[0].missedDrops, 0);
});

test("a falling drop replans on a sub-block displacement and a vanished drop lets the next one run", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.work.settings.maxAttempts = 1;
  const getDroppedItem = () => ({ name: "diamond", count: 1 });
  const falling = { id: 93, position: new Vec3(2.5, 66, 0.5), isValid: true, getDroppedItem };
  const next = { id: 94, position: new Vec3(5.5, 64, 0.5), isValid: true, getDroppedItem };
  f.bot.entities = { [falling.id]: falling, [next.id]: next };
  const goto = f.bot.pathfinder.goto;
  const visited = [];
  let changed, unrelated;
  f.bot.pathfinder.goto = async (goal) => {
    visited.push(goal.trackedEntity.id);
    if (goal.trackedEntity !== falling) return goto(goal);
    falling.position.y -= 0.6;
    changed = goal._hasChanged("entityMoved", falling);
    unrelated = goal._hasChanged("entityMoved", next);
    falling.isValid = false;
    throw new Error("Goal invalidated: entityGone");
  };
  f.work.enqueue({ kind: "collect", item: "diamond" });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.deepEqual(visited, [falling.id, next.id]);
  assert.equal(changed, true);
  assert.equal(unrelated, false);
  assert.equal(f.work.snapshot.history[0].missedDrops, 1);
  assert.equal(f.work.snapshot.history[0].collected, 1);
});

test("validates cuboids, aliases, dimensions and exact block counts before execution", () => {
  const f = fixture();
  assert.equal(plan.bounds(new Vec3(2, -3, 4), new Vec3(0, -1, 3)).volume, 18);
  assert.deepEqual(plan.resolveBlocks(f.bot.registry, "iron"), ["iron_ore", "deepslate_iron_ore"]);
  assert.ok(plan.resolveBlocks(f.bot.registry, "ores").includes("ancient_debris"));
  assert.deepEqual(plan.resolveBlocks(f.bot.registry, "iron, minecraft:diamond_ore"),
    ["iron_ore", "deepslate_iron_ore", "diamond_ore"]);
  assert.throws(() => f.work.enqueue({ kind: "mine", blocks: "unknown" }), /Неизвестный/);
  assert.throws(() => f.work.enqueue({ kind: "mine", count: "1.5" }), /целое число/);
  assert.throws(() => f.work.enqueue({ kind: "mine", blocks: "chest" }), /нельзя выбрать/);
  assert.throws(() => plan.bounds(new Vec3(0, 0, 0), new Vec3(100, 100, 100)), /большая/);
  assert.equal(f.work.busy, false);
  return f.work.dispose();
});

test("passage configuration is atomic, keeps stair headroom and reaches local commands", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  const before = plan.passageSettings(f.work.settings);
  assert.throws(() => f.work.configurePassages({ tunnelWidth: 3, stairHeight: 2 }), /Просвет/);
  assert.deepEqual(plan.passageSettings(f.work.settings), before);
  let prepares = 0;
  const replies = [];
  await commands.handleGatheringCommand(f.bot, f.work, "work",
    ["tunnels", "3", "2", "2", "4", "on", "12"],
    { prepare: async () => prepares++, reply: value => replies.push(value) });
  assert.equal(prepares, 0, "settings do not interrupt an active job");
  assert.equal(f.work.settings.stairHeight, 4);
  assert.equal(f.work.settings.placeTorches, true);
  assert.equal(f.work.settings.torchInterval, 12);
  assert.match(replies[0], /настроены/);
  const tunnel = commands.taskFromCommand(f.bot, f.work, "tunnel", ["10"]);
  assert.equal(tunnel.area.volume, 60, "manual tunnels use the saved 3x2 size");
});

for (const mode of ["on", "off", "empty", "rejected"]) test(`wall lighting ${mode} keeps equipment and gathering intact`, async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.work.configurePassages({ placeTorches: mode !== "off", torchInterval: 8 });
  const pick = f.item("iron_pickaxe");
  const torch = { ...f.item("torch"), count: 4 };
  f.items.push(pick);
  if (mode !== "empty") f.items.push(torch);
  for (const x of [2, 6, 10]) {
    f.put("iron_ore", x);
    f.put("stone", x - 1, 65, 2);
  }
  const wrappedDig = f.bot.dig;
  f.bot.dig = async (block, ...args) => {
    f.bot.entity.position = block.position.offset(-0.5, 0, 0.5);
    await wrappedDig(block, ...args);
  };
  const placements = [];
  f.bot.placeBlock = async (wall, face) => {
    assert.equal(f.bot.heldItem.name, "torch");
    assert.equal(Math.abs(face.y), 0, "lights attach to walls");
    assert.equal(wall.name, "stone");
    if (mode === "rejected") throw new Error("Server rejected placement");
    const pos = wall.position.plus(face);
    placements.push(pos);
    f.put("wall_torch", pos.x, pos.y, pos.z);
    torch.count--;
  };
  f.work.enqueue({ kind: "mine", blocks: "iron", count: 3, radius: 16 });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.work.snapshot.history[0].mined, 3);
  assert.equal(f.bot.heldItem, pick, "the tool is restored after lighting");
  assert.equal(placements.length, mode === "on" ? 2 : 0);
  if (mode === "on") {
    assert.equal(placements[0].distanceTo(placements[1]), 8);
    assert.equal(torch.count, 2);
    assert.ok(plan.keepItem(f.bot, torch), "delivery retains lighting supplies");
  }
  if (mode === "rejected") assert.ok(f.events.some(value => value.includes("Факел не установлен")));
});

test("delivery and return preserve the configured traversal options used by come", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.bot.pathfinder.setMoveOptions({ canDig: false });
  f.items.push(f.item("diamond"));
  const start = f.bot.entity.position.clone();
  const owner = { position: new Vec3(10, 64, 0.5), isValid: true };
  const routes = [];
  f.bot.lookAt = async () => {};
  f.bot.tossStack = async () => {};
  f.bot.pathfinder.goto = async goal => {
    routes.push(goal);
    assert.equal(f.bot.pathfinder.defaultMoveSettings.canDig, false);
    assert.equal(f.bot.pathfinder.defaultMoveSettings.canPlace, true);
    assert.equal(f.bot.pathfinder.defaultMoveSettings.maxDropDown, 3);
    assert.equal(f.bot.pathfinder.defaultMoveSettings.allowWaterDrop, true);
    assert.equal(f.bot.pathfinder.defaultMoveSettings.excavationWidth, 0);
    f.bot.entity.position = goal.trackedEntity ? owner.position.clone() : start.clone();
  };
  await f.work.deliver(() => owner);
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(routes.length, 2);
  assert.equal(f.dug.length, 0);
  assert.equal(f.work.snapshot.history[0].delivered, 1);
});

test("manual tunnel clearance keeps its own torches and still finishes the area", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.work.configurePassages({ placeTorches: true });
  f.items.push(f.item("iron_pickaxe"), { ...f.item("torch"), count: 4 });
  for (const x of [1, 2]) for (const y of [64, 65]) f.put("stone", x, y, 0);
  f.put("stone", 1, 65, 1);
  const original = f.bot.dig;
  f.bot.dig = async (block, ...args) => {
    f.bot.entity.position = new Vec3(block.position.x - 0.5, 64, 0.5);
    await original(block, ...args);
  };
  f.bot.placeBlock = async (wall, face) => {
    const pos = wall.position.plus(face);
    f.put("wall_torch", pos.x, pos.y, pos.z);
  };
  f.work.enqueue({ kind: "quarry", area: { min: new Vec3(1, 64, 0), max: new Vec3(2, 65, 0) } });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.work.snapshot.history[0].outcome, "готово");
  assert.equal(f.work.snapshot.history[0].mined, 4);
  assert.equal(f.bot.blockAt(new Vec3(1, 65, 0)).name, "wall_torch");
  assert.equal(f.dug.some(value => value.name === "wall_torch"), false);
});

for (const version of ["1.20.4", "26.1.2"])
  test(`harvests ore with a suitable tool, collects actual drops, restores movement on ${version}`, async (t) => {
    const f = fixture(version);
    t.after(() => f.work.dispose());
    f.items.push(f.item("golden_pickaxe"), f.item("iron_pickaxe"));
    f.put("diamond_ore", 2);
    f.put("diamond_ore", 3);
    const id = f.work.enqueue({ kind: "mine", blocks: "diamond", count: 1 });
    await until(f, () => f.work.snapshot.history.length === 1);
    assert.equal(f.dug.length, 1);
    assert.equal(f.dug[0].hand, "iron_pickaxe");
    assert.equal(f.work.snapshot.history[0].id, id);
    assert.equal(f.work.snapshot.history[0].mined, 1);
    assert.equal(f.work.snapshot.history[0].collected, 1);
    assert.equal(f.bot.pathfinder.defaultMoveSettings.canDig, true);
    assert.equal(f.bot.pathfinder.defaultMoveSettings.allowExcavatedDescent, false);
    assert.deepEqual(f.bot.pathfinder.defaultMoveSettings.exclusionAreasBreak, []);
  });

test("route digging respects the target count even for an already planned path", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.items.push(f.item("iron_pickaxe"));
  const first = f.put("diamond_ore", 2),
    second = f.put("diamond_ore", 3);
  const goto = f.bot.pathfinder.goto;
  f.bot.canSeeBlock = () => false;
  f.bot.pathfinder.goto = async (goal) => {
    if (goal.trackedEntity) return goto(goal);
    // Navigation may have planned both breaks before the first count changed.
    await f.bot.dig(first, true, "raycast");
    await f.bot.dig(second, true, "raycast");
  };
  f.work.enqueue({ kind: "mine", blocks: "diamond", count: 1 });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.work.snapshot.history[0].mined, 1);
  assert.equal(f.work.snapshot.history[0].outcome, "готово");
  assert.equal(f.dug.length, 1);
  assert.equal(f.bot.blockAt(second.position).name, "diamond_ore");
});

test("pauses for a missing harvesting tool and resumes after it is supplied", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.put("diamond_ore", 2);
  f.items.push(f.item("golden_pickaxe"));
  f.work.enqueue({ kind: "mine", blocks: "diamond", count: 1 });
  await until(f, () => f.work.snapshot.phase === "paused");
  assert.match(f.work.snapshot.reason, /инструмента/);
  assert.equal(f.dug.length, 0);
  f.items.push(f.item("iron_pickaxe"));
  f.work.resume();
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.dug.length, 1);
});

test("does not use a nearly broken tool when a fresh one is available", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.put("diamond_ore", 2);
  f.items.push(
    f.item("diamond_pickaxe", f.bot.registry.itemsByName.diamond_pickaxe.maxDurability - 3),
    f.item("iron_pickaxe"),
  );
  f.work.enqueue({ kind: "mine", blocks: "diamond", count: 1 });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.deepEqual(f.equipped, ["iron_pickaxe"]);
});

test("quarry clears upper layers first and pauses with protected blocks remaining", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.put("dirt", 2, 64);
  f.put("dirt", 2, 65);
  f.put("chest", 2, 66);
  f.work.enqueue({ kind: "quarry", area: { min: new Vec3(2, 64, 0), max: new Vec3(2, 66, 0) } });
  await until(f, () => f.work.snapshot.phase === "paused");
  assert.deepEqual(
    f.dug.map((v) => v.position.y),
    [65, 64],
  );
  assert.match(f.work.snapshot.reason, /не закончена/);
  assert.equal(f.work.snapshot.history.length, 0);
});

test("ore harvesting selects an efficient iron pick over an unenchanted netherite pick", async (t) => {
  const f = fixture("26.1.2");
  t.after(() => f.work.dispose());
  const ore = f.put("deepslate_diamond_ore", 1);
  const enchanted = f.item("iron_pickaxe");
  enchanted.enchants = [{ name: "efficiency", lvl: 5 }];
  f.items.push(f.item("netherite_pickaxe"), enchanted);
  f.work.enqueue({ kind: "mine", blocks: "diamond", count: 1 });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.dug[0].hand, "iron_pickaxe");
  assert.equal(f.bot.tool.getDigTime(ore, enchanted), 250);
  assert.equal(f.work.snapshot.history[0].mined, 1);
});

test("quarry does not claim success for unloaded chunks", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.bot.blockAt = () => null;
  f.work.enqueue({ kind: "quarry", area: { min: new Vec3(2, 64, 0), max: new Vec3(3, 64, 0) } });
  await until(f, () => f.work.snapshot.phase === "paused");
  assert.match(f.work.snapshot.reason, /не загружено 2/);
});

test("never digs blocks next to lava or removes the floor while standing on it", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.put("dirt", 2);
  f.put("lava", 3);
  f.work.enqueue({ kind: "mine", blocks: "dirt", count: 1 });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.dug.length, 0);
  assert.equal(f.work.snapshot.history[0].outcome, "частично");
  f.put("dirt", 0, 63);
  f.put("dirt", 1, 63);
  f.work.enqueue({ kind: "quarry", area: plan.bounds(new Vec3(0, 63, 0), new Vec3(0, 63, 0)) });
  await until(f, () => f.work.snapshot.history.length === 2);
  assert.equal(f.bot.entity.position.x, 1.5);
  assert.equal(f.dug.length, 1);
});

test("forest stays anchored, includes modern logs, and leaves are optional", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.put("oak_log", 2);
  f.put("oak_leaves", 3);
  f.put("oak_log", 20);
  f.work.enqueue({ kind: "forest", radius: 8, count: 0, scaffold: false });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.deepEqual(
    f.dug.map((v) => v.name),
    ["oak_log"],
  );
  assert.ok(f.blocks.has("20,64,0"));
  assert.ok(f.blocks.has("3,64,0"));
  if (f.bot.registry.blocksByName.pale_oak_log)
    assert.ok(f.work.validate({ kind: "forest" }).names.includes("pale_oak_log"));
});

test("failed targets are bounded and do not prevent the next queued job", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.put("dirt", 2);
  f.put("oak_log", 3);
  let failures = 0;
  f.bot.canDigBlock = (block) => block.name !== "dirt";
  const goto = f.bot.pathfinder.goto;
  f.bot.pathfinder.goto = async (goal) => {
    if (goal.x === 2.5) {
      failures++;
      throw new Error("no path");
    }
    return goto(goal);
  };
  f.work.enqueue({ kind: "mine", blocks: "dirt", count: 1 });
  f.work.enqueue({ kind: "forest", count: 1, scaffold: false });
  await until(f, () => f.work.snapshot.history.length === 2);
  assert.equal(failures, 2);
  assert.equal(f.work.snapshot.history[0].outcome, "частично");
  assert.equal(f.work.snapshot.history[1].outcome, "готово");
});

test("inventory pause survives, then auto-deposit preserves food, tools, equipment and pearls", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.put("dirt", 2);
  const chest = f.put("chest", 5);
  f.items.push(f.item("iron_pickaxe"), f.item("bread"), f.item("ender_pearl"), {
    ...f.item("cobblestone"),
    count: 64,
  });
  f.setSlots(2);
  f.work.enqueue({ kind: "mine", blocks: "dirt", count: 1 });
  await until(f, () => f.work.snapshot.phase === "paused");
  assert.match(f.work.snapshot.reason, /Инвентарь/);
  const transferred = [];
  f.bot.pathfinder.goto = async () => { f.bot.entity.position = new Vec3(3.5, 64, 0.5); };
  f.bot.openContainer = async () => ({
    close() {},
    async deposit(type) {
      const index = f.items.findIndex((v) => v.type === type);
      transferred.push(f.items[index].name);
      f.items.splice(index, 1);
      f.setSlots(8);
    },
  });
  f.work.setChest(chest.position);
  f.work.resume();
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.deepEqual(transferred, ["cobblestone"]);
  assert.equal(f.work.snapshot.history[0].deposited, 64);
  assert.ok(f.items.some((v) => v.name === "bread"));
  assert.ok(f.items.some((v) => v.name === "iron_pickaxe"));
});

test("paused or stopped equipment settles before any following dig can start", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.put("dirt", 2);
  f.items.push(f.item("diamond_shovel"));
  let release,
    equipStarted = false;
  f.bot.equip = async (item) => {
    equipStarted = true;
    await new Promise((resolve) => {
      release = resolve;
    });
    f.bot.heldItem = item;
  };
  f.work.enqueue({ kind: "mine", blocks: "dirt", count: 1 });
  await until(f, () => equipStarted);
  f.work.pause();
  assert.throws(() => f.work.resume(), /Дождитесь/);
  let stopped = false;
  const stopping = f.work.stop().then(() => {
    stopped = true;
  });
  await delay(15);
  assert.equal(stopped, false);
  assert.equal(f.dug.length, 0);
  release();
  await stopping;
  assert.equal(f.dug.length, 0);
  assert.equal(f.work.snapshot.active, null);
  assert.equal(f.work.snapshot.queue.length, 0);
  assert.equal(f.bot.pathfinder.defaultMoveSettings.canDig, true);
  assert.equal(f.bot.pathfinder.defaultMoveSettings.allowExcavatedDescent, false);
  assert.deepEqual(f.bot.pathfinder.defaultMoveSettings.exclusionAreasBreak, []);
  assert.deepEqual(f.bot.pathfinder.defaultMoveSettings.exclusionAreasPlace, []);
});

test("survival interruption resumes the same job, but an owner pause does not auto-resume", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.put("dirt", 2);
  f.bot.launcherSurvival = { busy: true };
  f.work.enqueue({ kind: "mine", blocks: "dirt", count: 1 });
  await until(f, () => f.work.snapshot.phase === "paused");
  f.work.pause("Пауза владельца");
  f.bot.launcherSurvival.busy = false;
  for (let i = 0; i < 10; i++) {
    f.bot.emit("physicsTick");
    await delay(2);
  }
  assert.equal(f.dug.length, 0);
  assert.equal(f.work.snapshot.phase, "paused");
  f.work.resume();
  await until(f, () => f.work.snapshot.history.length === 1);
});

test("collect only credits this bot picking up the selected item; competitors do not count", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  const drop = {
    id: 10,
    position: new Vec3(2, 64, 0),
    isValid: true,
    getDroppedItem: () => ({ name: "raw_iron", count: 4 }),
  };
  f.bot.entities[10] = drop;
  f.work.enqueue({ kind: "collect", radius: 8, item: "raw_iron" });
  f.bot.emit("playerCollect", { id: 99 }, drop);
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.work.snapshot.history[0].collected, 4);
});

test("local launcher commands are routed privately, regular text still uses bot chat, errors reach the UI", async () => {
  const chat = [],
    received = [],
    results = [];
  const bot = {
    launcherCommandPrefix: "!",
    chat: (message) => chat.push(message),
    launcherCommand: async (message) => {
      received.push(message);
      if (message === "!invalid") throw new Error("invalid task");
    },
  };
  async function* lines() {
    for (const message of ["!work pause", "hello", "!invalid"])
      yield JSON.stringify({ type: "chat", requestId: message, message });
  }
  await worker.handleLauncherMessages(
    lines(),
    () => bot,
    (type, payload) => results.push({ type, ...payload }),
  );
  assert.deepEqual(chat, ["hello"]);
  assert.deepEqual(received, ["!work pause", "!invalid"]);
  assert.equal(results[2].error, "invalid task");
});

test("named areas and tunnel direction are validated before stopping active movement", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  const replies = [];
  let preparations = 0;
  const hooks = {
    prepare: async () => {
      preparations++;
    },
    reply: (value) => replies.push(value),
  };
  await assert.rejects(
    commands.handleGatheringCommand(f.bot, f.work, "mine", ["unknown"], hooks),
    /Неизвестный/,
  );
  assert.equal(preparations, 0);
  f.work.setCorner("arena", 1, new Vec3(2, 64, 0));
  f.work.setCorner("arena", 2, new Vec3(4, 66, 2));
  assert.equal(commands.taskFromCommand(f.bot, f.work, "quarry", ["arena"]).area.volume, 27);
  const tunnel = commands.taskFromCommand(f.bot, f.work, "tunnel", ["10", "2", "3"]);
  assert.equal(tunnel.area.min.z, -10);
  assert.equal(tunnel.area.max.z, -1);
  assert.equal(tunnel.area.min.y, 64);
  assert.equal(tunnel.area.max.y, 66);
  assert.equal(tunnel.area.volume, 60);
});

test("owner position and crosshair selections fill launcher corners and chest without interrupting work", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  const owner = { position: new Vec3(-0.2, 64.8, 2.9), eyeHeight: 1.62, yaw: 0, pitch: 0 };
  const lookedAt = f.put("chest", 0, 65, -2);
  let rayOrigin, rayDirection;
  f.bot.world = { raycast(origin, direction, distance) {
    rayOrigin = origin; rayDirection = direction;
    assert.equal(distance, 6);
    return lookedAt;
  } };
  let preparations = 0;
  const hooks = { owner: () => owner, prepare: () => { preparations++; }, reply: () => {} };
  await commands.handleGatheringCommand(f.bot, f.work, "area", ["launcher", "1", "owner"], hooks);
  await commands.handleGatheringCommand(f.bot, f.work, "area", ["launcher", "2", "look"], hooks);
  await commands.handleGatheringCommand(f.bot, f.work, "stash", ["look"], hooks);
  const selection = f.work.snapshot.selection;
  assert.deepEqual(selection.areas.launcher[1], new Vec3(-1, 64, 2));
  assert.deepEqual(selection.areas.launcher[2], lookedAt.position);
  assert.deepEqual(selection.chest, lookedAt.position);
  assert.equal(rayOrigin.y, owner.position.y + 1.62);
  assert.equal(Math.abs(rayDirection.x), 0);
  assert.equal(rayDirection.z, -1, "zero yaw and pitch remain valid");
  assert.equal(preparations, 0);
  assert.deepEqual(f.progress.at(-1).selection, selection, "launcher receives coordinates immediately");
  const before = selection.chest;
  f.bot.world.raycast = () => f.put("stone", 2, 64, 0);
  await assert.rejects(commands.handleGatheringCommand(f.bot, f.work, "stash", ["look"], hooks), /сундук/);
  assert.deepEqual(f.work.snapshot.selection.chest, before, "an invalid target preserves the saved chest");
  f.bot.world.raycast = () => null;
  await assert.rejects(commands.handleGatheringCommand(f.bot, f.work, "area", ["launcher", "1", "look"], hooks), /прицел/);
  await assert.rejects(commands.handleGatheringCommand(f.bot, f.work, "area", ["launcher", "1", "owner"], { ...hooks, owner: () => null }), /не виден/);
});

test("reselecting a distant area can replace both corners while oversized work stays blocked", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.work.setCorner("launcher", 1, new Vec3(0, 64, 0));
  f.work.setCorner("launcher", 2, new Vec3(2, 66, 2));
  f.work.setCorner("launcher", 1, new Vec3(10000, 64, 10000));
  assert.equal(f.work.snapshot.selection.areas.launcher[1].x, 10000);
  assert.throws(() => commands.taskFromCommand(f.bot, f.work, "quarry", ["launcher"]), /слишком большая/);
  f.work.setCorner("launcher", 2, new Vec3(10002, 66, 10002));
  assert.equal(commands.taskFromCommand(f.bot, f.work, "quarry", ["launcher"]).area.volume, 27);
});

test("explicit local commands use the running prefix and can never fall through to public chat", async () => {
  const commands = [],
    chat = [],
    results = [];
  const bot = {
    launcherCommandPrefix: "$",
    launcherCommand: (message) => commands.push(message),
    chat: (message) => chat.push(message),
  };
  async function* lines() {
    yield JSON.stringify({ type: "command", requestId: "task", message: "forest 16 0" });
  }
  await worker.handleLauncherMessages(
    lines(),
    () => bot,
    (type, result) => results.push({ type, ...result }),
  );
  assert.deepEqual(commands, ["$forest 16 0"]);
  assert.deepEqual(chat, []);
  delete bot.launcherCommand;
  await worker.handleLauncherMessages(
    lines(),
    () => bot,
    (type, result) => results.push({ type, ...result }),
  );
  assert.match(results[1].error, /ещё не готовы/);
  assert.deepEqual(chat, []);
});

test("owner commands execute in order, and a rejection does not disable later commands", async () => {
  let release;
  const events = [];
  const handler = worker.createCommandQueue(async (action) => {
    events.push(`${action}:start`);
    if (action === "stop")
      await new Promise((resolve) => {
        release = resolve;
      });
    if (action === "invalid") throw new Error("invalid");
    events.push(`${action}:end`);
  });
  const stopping = handler("stop");
  const starting = handler("mine");
  await delay(10);
  assert.deepEqual(events, ["stop:start"]);
  release();
  await stopping;
  await starting;
  await assert.rejects(handler("invalid"), /invalid/);
  await handler("resume");
  assert.deepEqual(events, [
    "stop:start",
    "stop:end",
    "mine:start",
    "mine:end",
    "invalid:start",
    "resume:start",
    "resume:end",
  ]);
});

test("a pickup that invalidates a dynamic navigation goal is still counted as success", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  const drop = {
    id: 11,
    position: new Vec3(2, 64, 0),
    isValid: true,
    getDroppedItem: () => ({ name: "raw_iron", count: 3 }),
  };
  f.bot.entities[11] = drop;
  const goto = f.bot.pathfinder.goto;
  f.bot.pathfinder.goto = async (goal) => {
    await goto(goal);
    if (goal.trackedEntity) throw new Error("Goal invalidated: entityGone");
  };
  f.work.enqueue({ kind: "collect" });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.work.snapshot.history[0].collected, 3);
  assert.equal(f.work.snapshot.history[0].outcome, "готово");
});

test("bow defense temporarily pauses gathering and resumes without cancelling its queue", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.put("dirt", 2);
  f.bot.launcherDefendingBow = true;
  f.work.enqueue({ kind: "mine", blocks: "dirt", count: 1 });
  await until(f, () => f.work.snapshot.phase === "paused");
  assert.match(f.work.snapshot.reason, /стрел/);
  assert.equal(f.dug.length, 0);
  f.bot.launcherDefendingBow = false;
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.dug.length, 1);
});

test("delivery preempts an inventory pause, tosses loot beside the owner and returns to the saved work", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.items.push({ ...f.item("spruce_log"), count: 24 }, f.item("iron_axe"), f.item("bread"));
  f.put("dirt", 2);
  f.setSlots(2);
  f.work.enqueue({ kind: "mine", blocks: "dirt", count: 1 });
  await until(f, () => f.work.snapshot.phase === "paused");
  const origin = f.bot.entity.position.clone();
  const owner = { id: 2, position: new Vec3(8, 64, 0), isValid: true };
  const tossed = [];
  f.bot.lookAt = async () => {};
  const goto = f.bot.pathfinder.goto;
  f.bot.pathfinder.goto = async (goal) => {
    if (goal.trackedEntity === owner) f.bot.entity.position = owner.position.offset(-1, 0, 0);
    else if (goal.distance != null) f.bot.entity.position = origin.clone();
    else return goto(goal);
  };
  f.bot.tossStack = async (item) => {
    assert.ok(f.bot.entity.position.distanceTo(owner.position) <= 3.5);
    tossed.push(item.name);
    f.items.splice(f.items.indexOf(item), 1);
    f.setSlots(30);
  };
  await f.work.deliver(() => owner);
  await until(f, () => f.work.snapshot.history.length === 2);
  assert.deepEqual(tossed, ["spruce_log"]);
  assert.equal(f.work.snapshot.history[0].delivered, 24);
  assert.equal(f.work.snapshot.history[1].mined, 1);
  assert.ok(f.items.some((item) => item.name === "iron_axe"));
  assert.ok(f.items.some((item) => item.name === "bread"));
  assert.equal(f.bot.entity.position.distanceTo(origin), 0);
});

test("delivery retains an explicit owner pause and never tosses when the owner is absent", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.items.push(f.item("spruce_log"));
  await assert.rejects(f.work.deliver(() => null), /Владелец/);
  f.put("dirt", 2);
  f.work.enqueue({ kind: "mine", blocks: "dirt", count: 1 });
  f.work.pause();
  await f.work.task;
  let tossed = false;
  f.bot.tossStack = async () => {
    tossed = true;
  };
  f.bot.lookAt = async () => {};
  const owner = { position: f.bot.entity.position.clone(), isValid: true };
  f.bot.pathfinder.goto = async () => {};
  await f.work.deliver(() => owner);
  await until(f, () => f.work.snapshot.history.length === 1 && f.work.snapshot.phase === "paused");
  assert.equal(tossed, true);
  assert.equal(f.work.snapshot.active.kind, "mine");
  assert.match(f.work.snapshot.reason, /владельца/);
  assert.equal(f.dug.length, 0);
});

test("delivery builds outside the mining radius, retains construction blocks and restores movement", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.items.push({ ...f.item("cobbled_deepslate"), count: 64 }, { ...f.item("cobblestone"), count: 20 }, { ...f.item("diamond"), count: 7 }, f.item("iron_pickaxe"));
  const origin = f.bot.entity.position.clone();
  const owner = { position: new Vec3(50, 70, 0), isValid: true };
  const obstacle = f.put("stone", 49, 68);
  const chest = f.put("chest", 49, 69);
  f.setSlots(0);
  f.bot.lookAt = async () => {};
  const tossed = [];
  f.bot.tossStack = async item => { tossed.push([item.name, item.count]); f.items.splice(f.items.indexOf(item), 1); };
  f.bot.pathfinder.goto = async (goal, options) => {
    const movement = f.bot.pathfinder.defaultMoveSettings;
    if (!movement.canDig) {
      assert.equal(movement.canPlace, true);
      assert.equal(movement.allow1by1towers, true);
      throw new NavigationError("noPath", "Pathfinding failed: noPath");
    }
    assert.equal(movement.canDig, true);
    assert.equal(movement.canPlace, true);
    assert.equal(movement.allow1by1towers, true);
    assert.equal(options.allowMiningPrefix, false);
    assert.equal(movement.exclusionAreasPlace.at(-1)(obstacle), 0);
    assert.equal(movement.exclusionAreasBreak.at(-1)(chest), 1000000);
    if (goal.trackedEntity === owner) {
      assert.equal(movement.exclusionAreasBreak.at(-1)(obstacle), 0);
      await f.bot.dig(obstacle, true, "raycast");
      f.bot.entity.position = owner.position.offset(-1, 0, 0);
    } else f.bot.entity.position = origin.clone();
  };
  await f.work.deliver(() => owner);
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.deepEqual(tossed, [["cobblestone", 20], ["diamond", 7]]);
  assert.equal(f.items.find(item => item.name === "cobbled_deepslate").count, 64);
  assert.equal(f.work.snapshot.history[0].delivered, 27);
  assert.deepEqual(f.bot.pathfinder.defaultMoveSettings.exclusionAreasPlace, []);
  assert.equal(f.bot.pathfinder.defaultMoveSettings.maxDropDown, 3);
});

test("delivery reserves a partial stack and reports missing building material on noPath", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.items.push({ ...f.item("cobblestone"), count: 50 }, { ...f.item("cobbled_deepslate"), count: 50 }, f.item("diamond"));
  const owner = { position: f.bot.entity.position.clone(), isValid: true };
  f.bot.pathfinder.goto = async () => {};
  f.bot.lookAt = async () => {};
  const partial = [];
  f.bot.toss = async (type, metadata, count) => { partial.push([type, count]); };
  f.bot.tossStack = async () => {};
  await f.work.deliver(() => owner);
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.deepEqual(partial, [[f.bot.registry.itemsByName.cobbled_deepslate.id, 36]]);
  f.items.splice(0, 2);
  f.bot.pathfinder.goto = async () => { throw new NavigationError("noPath", "Pathfinding failed: noPath"); };
  await f.work.deliver(() => owner);
  await until(f, () => f.work.snapshot.phase === "paused");
  assert.match(f.work.snapshot.reason, /строительные блоки/);
});

test("typing forest without a prefix in the launcher runs locally instead of public chat", async () => {
  const sent = [],
    local = [],
    events = [];
  const bot = {
    launcherCommandPrefix: "!",
    launcherBareCommands: commands.COMMANDS,
    launcherCommand: async (message) => local.push(message),
    chat: async (message) => sent.push(message),
  };
  const messages = [
    JSON.stringify({ type: "chat", requestId: "f", message: "forest" }),
    JSON.stringify({ type: "chat", requestId: "s", message: "привет" }),
  ];
  await worker.handleLauncherMessages(
    messages,
    () => bot,
    (type, payload) => events.push({ type, ...payload }),
  );
  assert.deepEqual(local, ["!forest"]);
  assert.deepEqual(sent, ["привет"]);
  assert.ok(events.every((event) => !event.error));
});

test("a scan failure becomes an actionable pause instead of getting stuck at zero", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.bot.findBlocks = () => {
    throw new Error("Сервер ещё не прислал чанки");
  };
  f.work.enqueue({ kind: "forest" });
  await until(f, () => f.work.snapshot.phase === "paused");
  assert.match(f.work.snapshot.reason, /не прислал чанки/);
});

test("health recovery resumes delivery and the interrupted work without a second command", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.bot.health = 6;
  f.put("dirt", 2);
  f.items.push({ ...f.item("spruce_log"), count: 12 }, f.item("bread"));
  f.work.enqueue({ kind: "mine", blocks: "dirt", count: 1 });
  await until(f, () => f.work.snapshot.phase === "paused");
  const owner = { position: f.bot.entity.position.clone(), isValid: true };
  const tossed = [];
  f.bot.pathfinder.goto = async () => {};
  f.bot.lookAt = async () => {};
  f.bot.tossStack = async (item) => {
    tossed.push(item.name);
    f.items.splice(f.items.indexOf(item), 1);
  };
  const id = await f.work.deliver(() => owner);
  await until(f, () => f.work.snapshot.phase === "paused");
  assert.deepEqual(tossed, []);
  assert.equal(await f.work.deliver(() => owner), id, "repeated delivery keeps the same job");
  f.bot.health = 10;
  await until(f, () => f.work.snapshot.history.length === 2);
  assert.deepEqual(tossed, ["spruce_log"]);
  assert.equal(f.work.snapshot.history[0].delivered, 12);
  assert.equal(f.work.snapshot.history[1].mined, 1);
});

for (const crew of [false, true]) test(`mining finishes a connected vein before a visible neighbouring vein; crew=${crew}`, async (t) => {
  const f = fixture(undefined, crew ? { crew: crewFor(fleetCrew.createHub(), 'a') } : {});
  t.after(() => f.work.dispose());
  f.items.push(f.item('iron_pickaxe'));
  const first = f.put('iron_ore', 2);
  const hidden = f.put('iron_ore', 2, 65);
  const other = f.put('iron_ore', 5);
  f.bot.canSeeBlock = block => !block.position.equals(hidden.position) || !f.blocks.has(plan.key(first.position));
  // Even after the first block opens, the next block needs an approach rather
  // than an immediate dig. The visible other vein must not win that decision.
  let approached = false;
  f.bot.canDigBlock = block => !block.position.equals(hidden.position) || approached;
  const goto = f.bot.pathfinder.goto;
  f.bot.pathfinder.goto = async goal => {
    if (!goal.trackedEntity) approached = true;
    return goto(goal);
  };
  f.work.enqueue({ kind: 'mine', blocks: 'iron', count: 3, radius: 8 });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.deepEqual(f.dug.filter(v => v.name === 'iron_ore').map(v => plan.key(v.position)),
    [plan.key(first.position), plan.key(hidden.position), plan.key(other.position)]);
});

for (const reserved of [false, true]) test(`mining continues across crew cells while respecting another miner; reserved=${reserved}`, async (t) => {
  const hub = fleetCrew.createHub();
  const f = fixture(undefined, { crew: crewFor(hub, 'a') });
  t.after(() => f.work.dispose());
  f.bot.entity.position = new Vec3(6.5, 64, 0.5);
  f.items.push(f.item('iron_pickaxe'));
  const first = f.put('iron_ore', 7), next = f.put('iron_ore', 8), other = f.put('iron_ore', 3);
  if (reserved) {
    const task = f.work.validate({ kind: 'mine', blocks: 'iron', radius: 12 });
    const groups = fleetCrew.groupSites(task, [next.position], next.position, 'overworld');
    hub.handle('b', 'claim', { scope: fleetCrew.scopeOf(task), dim: 'overworld', pos: next.position,
      sites: [...groups.values()].map(fleetCrew.siteSummary), zone: 'cube', zoneCap: 2 });
  }
  let approached = false;
  f.bot.canDigBlock = block => !block.position.equals(next.position) || approached;
  const goto = f.bot.pathfinder.goto;
  f.bot.pathfinder.goto = async goal => { if (!goal.trackedEntity) approached = true; return goto(goal); };
  f.work.enqueue({ kind: 'mine', blocks: 'iron', count: reserved ? 2 : 3, radius: 12 });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.deepEqual(f.dug.filter(v => v.name === 'iron_ore').map(v => plan.key(v.position)),
    (reserved ? [first, other] : [first, next, other]).map(block => plan.key(block.position)));
});

for (const hasAxe of [true, false]) test(`wood harvesting never treats a stick as a tool on 26.3, axe=${hasAxe}`, async (t) => {
  const f = fixture("26.3");
  t.after(() => f.work.dispose());
  f.bot.game.gameMode = "creative"; // Every item has the same dig time.
  const stick = f.item("stick");
  f.items.push(stick);
  f.bot.heldItem = stick;
  if (hasAxe) f.items.push(f.item("iron_axe"));
  f.put("oak_log", 2);
  f.work.enqueue({ kind: "forest", count: 1, scaffold: false });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.dug[0].hand, hasAxe ? "iron_axe" : undefined);
});

test("a connected forest keeps chopping the nearby branch before following a lower distant branch", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  const first = f.put("oak_log", 1);
  const nearby = f.put("oak_log", 2, 65);
  f.put("oak_log", 3);
  f.work.enqueue({ kind: "forest", count: 2, scaffold: false });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.deepEqual(f.dug.map(({ position }) => position), [first.position, nearby.position]);
});

test("reachable tree logs are chopped together with one axe selection before chasing drops", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  const held = f.item("diamond_axe", 9);
  f.items.push(f.item("feather"), f.item("iron_pickaxe"), f.item("iron_axe"), f.item("diamond_axe"), held);
  f.bot.heldItem = held;
  for (let y = 64; y <= 66; y++) f.put("spruce_log", 2, y);
  let scans = 0;
  const find = f.bot.findBlocks;
  f.bot.findBlocks = (options) => {
    scans++;
    return find(options);
  };
  const goto = f.bot.pathfinder.goto;
  f.bot.pathfinder.goto = async (goal) => {
    if (goal.trackedEntity) assert.equal(f.dug.length, 3, "finish nearby logs before collecting");
    return goto(goal);
  };
  f.work.enqueue({ kind: "forest", count: 3, scaffold: false });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.work.snapshot.history[0].collected, 3);
  assert.deepEqual(f.equipped, []);
  assert.ok(f.dug.every(({ hand }) => hand === "diamond_axe"));
  assert.equal(scans, 1, "reuse the loaded targets while chopping the tree");
});

test("forest resumes an out-of-reach trunk before picking up drops or cutting leaves", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.work.settings.scanLimit = 2;
  f.put("spruce_leaves", 1);
  f.put("spruce_leaves", 1, 64, 1);
  for (let y = 64; y <= 68; y++) f.put("spruce_log", 2, y);
  f.bot.canDigBlock = (block) => Math.abs(block.position.y - f.bot.entity.position.y) <= 2;
  const goto = f.bot.pathfinder.goto;
  const digsAtPickup = [];
  f.bot.pathfinder.goto = async (goal) => {
    if (goal.trackedEntity) {
      digsAtPickup.push(f.dug.length);
      return goto(goal);
    }
    f.bot.entity.position = new Vec3(1.5, Math.floor(goal.y) - 2, 0.5);
  };
  f.work.enqueue({ kind: "forest", radius: 8, leaves: true, scaffold: false });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.deepEqual(f.dug.map((block) => block.name), [...Array(5).fill("spruce_log"), "spruce_leaves", "spruce_leaves"]);
  assert.equal(digsAtPickup[0], 5);
  assert.equal(f.work.snapshot.history[0].outcome, "готово");
});

for (const gap of [false, true]) test(`forest starts below a visible upper log${gap ? " across an old gap" : " behind foliage"}`, async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.work.settings.scanLimit = 1;
  f.put("oak_log", 4, 66);
  if (!gap) f.put("oak_log", 4, 65);
  f.put("oak_log", 4, 64);
  let opened = false;
  const approaches = [];
  f.bot.canDigBlock = block => block.position.y > 64 || opened;
  const goto = f.bot.pathfinder.goto;
  f.bot.pathfinder.goto = async (goal) => {
    if (goal.trackedEntity) return goto(goal);
    approaches.push(goal.y);
    opened = true;
  };
  f.work.enqueue({ kind: "forest", radius: 8, scaffold: false });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.deepEqual(approaches, [64.5]);
  assert.deepEqual(f.dug.map(({ position }) => position.y), gap ? [64, 66] : [64, 65, 66]);
  assert.equal(f.work.snapshot.history[0].collected, gap ? 2 : 3);
});

test("forest retries a skipped lower log when removing the upper log exposes it", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.work.settings.maxAttempts = 1;
  const bottom = f.put("oak_log", 4, 64);
  const top = f.put("oak_log", 4, 65);
  f.bot.canDigBlock = (block) => block.position.equals(top.position) || f.bot.blockAt(top.position).name === "air";
  const goto = f.bot.pathfinder.goto;
  const digsAtPickup = [];
  f.bot.pathfinder.goto = async (goal) => {
    if (goal.trackedEntity) {
      digsAtPickup.push(f.dug.length);
      return goto(goal);
    }
    throw new NavigationError("noPath", "The bottom log is still hidden");
  };
  f.work.enqueue({ kind: "forest", radius: 8, scaffold: false, routeDig: false });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.deepEqual(f.dug.map(({ position }) => position), [top.position, bottom.position]);
  assert.deepEqual(digsAtPickup, [2, 2]);
  assert.equal(f.work.snapshot.history[0].outcome, "готово");
});

for (const count of [0, 1]) test(`forest handles a drop on another eligible log with count=${count}`, async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  const first = f.put("oak_log", 2, 65);
  let onLog;
  f.bot.once("itemDrop", (entity) => {
    onLog = f.put("oak_log", 4, 65);
    entity.position = onLog.position.offset(0.5, 1.125, 0.5);
  });
  const supportsAtPickup = [];
  const goto = f.bot.pathfinder.goto;
  f.bot.pathfinder.goto = async (goal) => {
    if (goal.trackedEntity) supportsAtPickup.push(f.bot.blockAt(onLog.position).name);
    return goto(goal);
  };
  f.work.enqueue({ kind: "forest", radius: 8, count, scaffold: false });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.deepEqual(f.dug.map(({ position }) => position), count ? [first.position] : [first.position, onLog.position]);
  assert.deepEqual(supportsAtPickup, count ? ["oak_log"] : ["air", "air"]);
  assert.equal(f.work.snapshot.history[0].collected, count || 2);
});

for (const [label, layers, routeDig, occupied, overhang, falling] of [
  ["one leaf under the loot after reaching the log quota", 1, true, false, false],
  ["two layers supporting an item over the edge", 2, true, false, true],
  ["cleanup disabled by route permissions", 1, false, false, false],
  ["leaf supporting another player", 1, true, true, false],
  ["loot still falling towards a leaf when pickup starts", 1, true, false, false, true],
]) test(`forest handles ${label}`, async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  const log = f.put("oak_log", 2, 67);
  const leaves = Array.from({ length: layers }, (_, index) => f.put("oak_leaves", 3, 66 - index));
  const untouched = f.put("oak_leaves", 3, 66, 1);
  f.put("dirt", 3, 63);
  if (overhang) f.put("dirt", 4, 63);
  if (occupied) f.bot.entities[99] = { type: "player", position: new Vec3(3.5, 67, 0.5) };
  const x = overhang ? 4.04 : 3.5;
  let loot;
  f.bot.on("itemDrop", (entity) => {
    if (!loot) {
      loot = entity;
      loot.position = new Vec3(x, 67.125, 0.5);
      if (falling) {
        loot.position.y += 0.75;
        setTimeout(() => { loot.position.y = 67.125; }, 30);
      }
    } else if (entity.getDroppedItem().name === "oak_leaves") {
      const support = leaves.find(leaf => f.bot.blockAt(leaf.position).name === "oak_leaves");
      loot.position.y = support ? support.position.y + 1.125 : 64.125;
      entity.isValid = false;
    }
  });
  const goto = f.bot.pathfinder.goto;
  let heightAtPickup;
  f.bot.pathfinder.goto = async (goal) => {
    if (goal.trackedEntity === loot) heightAtPickup = loot.position.y;
    return goto(goal);
  };
  f.work.enqueue({ kind: "forest", count: 1, radius: 8, scaffold: false, routeDig });
  await until(f, () => f.work.snapshot.history.length === 1);
  const clear = routeDig && !occupied;
  assert.deepEqual(f.dug.map(({ position }) => position), [log, ...(clear ? leaves : [])].map(block => block.position));
  assert.equal(heightAtPickup, clear ? 64.125 : 67.125);
  assert.equal(f.bot.blockAt(untouched.position).name, "oak_leaves");
  assert.equal(f.work.snapshot.history[0].mined, 1);
  assert.equal(f.work.snapshot.history[0].collected, 1);
});

for (const [kind, smoothAimSpeed, smoothAim] of [
  ["forest", 100, true], ["mine", 200, true], ["forest", 100, false],
]) test(`${kind} uses work aim before breaking a block at speed ${smoothAimSpeed}, enabled=${smoothAim}`, async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.work.configureAim({ smoothAim, smoothAimSpeed });
  f.work.settings.operationTimeoutMs = 2000;
  f.put(kind === "forest" ? "oak_log" : "dirt", 2);
  f.bot.entity.yaw = Math.PI / 2;
  f.bot.entity.pitch = 0;
  const angles = [];
  f.bot.look = async (yaw, pitch, force) => {
    assert.equal(force, true);
    assert.equal(f.dug.length, 0, "the action waits until aiming ends");
    angles.push(yaw);
    Object.assign(f.bot.entity, { yaw, pitch });
  };
  f.work.enqueue({ kind, blocks: "dirt", count: 1, scaffold: false });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.work.snapshot.history[0].mined, 1);
  assert.equal(angles.length, !smoothAim ? 0 : smoothAimSpeed === 100 ? 18 : 9);
  if (smoothAim) {
    assert.ok(Math.abs(Math.cos(angles.at(-1))) < 1e-9 && Math.sin(angles.at(-1)) < -0.99);
    const progress = [Math.PI / 2, ...angles];
    const steps = progress.slice(1).map((angle, index) => Math.abs(angle - progress[index]));
    assert.ok(steps[0] < Math.max(...steps) && steps.at(-1) < Math.max(...steps));
    const correctionSteps = Math.round(angles.length / 4);
    const remaining = angles.at(-correctionSteps - 1) - angles.at(-1);
    assert.ok(remaining > 0 && remaining <= Math.PI / 90 + 1e-9);
    const mainSteps = angles.length - correctionSteps;
    const first = 1 / mainSteps;
    const minimumJerk = 10 * first ** 3 - 15 * first ** 4 + 6 * first ** 5;
    const expected = progress[0] + (angles[mainSteps - 1] - progress[0]) * minimumJerk;
    assert.ok(Math.abs(angles[0] - expected) < 1e-9, "the main movement follows minimum jerk");
  }
});

test("a short turn crosses the yaw boundary by the shortest arc", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.work.configureAim({ smoothAim: true });
  f.put("oak_log", 0, 64, 3);
  const initialYaw = Math.PI * 179 / 180;
  f.bot.entity.position.x = 0.4;
  f.bot.entity.yaw = initialYaw;
  f.bot.entity.pitch = Math.atan2(-1.12, Math.hypot(0.1, 3));
  const angles = [];
  f.bot.look = async (yaw, pitch) => {
    angles.push(yaw);
    Object.assign(f.bot.entity, { yaw, pitch });
  };
  f.work.enqueue({ kind: "forest", count: 1 });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.dug.length, 1);
  assert.equal(angles.length, 3);
  assert.ok(angles.every(yaw => yaw > initialYaw && yaw - initialYaw < Math.PI / 45));
  assert.ok(Math.abs(angles.at(-1) - (Math.atan2(-0.1, -3) + 2 * Math.PI)) < 1e-9);
});

test("the final correction starts from the camera's actual yaw", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.work.configureAim({ smoothAim: true });
  f.put("oak_log", 2);
  f.bot.entity.yaw = Math.PI / 2;
  f.bot.entity.pitch = 0;
  const angles = [];
  let actualYaw;
  f.bot.look = async (yaw, pitch) => {
    angles.push(yaw);
    // Model a camera correction from the game just as the main movement ends.
    if (angles.length === 13) actualYaw = yaw + Math.PI / 180;
    Object.assign(f.bot.entity, { yaw: angles.length === 13 ? actualYaw : yaw, pitch });
  };
  f.work.enqueue({ kind: "forest", count: 1 });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.dug.length, 1);
  assert.ok(Math.abs(angles[13] - actualYaw) < 0.005);
  assert.ok(Math.abs(angles.at(-1) + Math.PI / 2) < 1e-9);
});

test("stopping during smooth work aim cancels the turn and the block action", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.work.configureAim({ smoothAim: true });
  f.put("oak_log", 2);
  f.bot.entity.yaw = Math.PI / 2;
  f.bot.entity.pitch = 0;
  let turns = 0, stopping;
  f.bot.look = async () => {
    turns++;
    stopping ??= f.work.stop();
  };
  f.work.enqueue({ kind: "forest", count: 1 });
  await until(f, () => Boolean(stopping));
  await stopping;
  assert.equal(turns, 1);
  assert.equal(f.dug.length, 0);
});

test("work aim applies immediately without stopping the task and validates the slider range", async (t) => {
  const changed = [];
  const f = fixture("26.1.2", { onAimChange: (aim) => changed.push(aim) });
  t.after(() => f.work.dispose());
  const apply = (...args) => commands.handleGatheringCommand(f.bot, f.work, "work", ["aim", ...args], {
    prepare: () => assert.fail("aim setting should not interrupt work"),
    reply: () => {},
  });
  assert.equal(f.work.settings.smoothAim, false);
  await apply("on", "150");
  await assert.rejects(apply("on", "201"), /Скорость наведения/);
  await apply("off", "75");
  assert.deepEqual(changed, [{ smoothAim: true, smoothAimSpeed: 150 }, { smoothAim: false, smoothAimSpeed: 75 }]);
});

test("a forest area keeps its trunk focus below the layer selected by the area scan", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  for (let y = 64; y <= 67; y++) f.put("spruce_log", 2, y);
  f.work.enqueue({ kind: "forest", scaffold: false,
    area: { min: new Vec3(2, 65, 0), max: new Vec3(2, 67, 0) } });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.deepEqual(f.dug.map(({ position }) => position.y), [65, 66, 67]);
  assert.equal(f.bot.blockAt(new Vec3(2, 64, 0)).name, "spruce_log");
});

test("a stationary forest approach stops its movement, clears foliage and retries on foot", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.work.settings.moveTimeoutMs = 30;
  f.bot.pathfinder.defaultMoveSettings.allowSprinting = true;
  f.bot.pathfinder.defaultMoveSettings.allowParkour = true;
  f.put("oak_leaves", 1, 65);
  f.put("oak_log", 4, 64);
  let walking = false, release, stopped = 0;
  const movementOptions = [];
  f.bot.clearControlStates = () => { walking = false; };
  f.bot.pathfinder.stop = async () => {
    if (!release) return;
    assert.equal(walking, false, "forward and sprint are released before waiting for the path to stop");
    stopped++;
    release();
    release = null;
  };
  f.bot.world = { raycast: () => f.bot.entity.position.x > 2 ? f.bot.blockAt(new Vec3(4, 64, 0)) : null };
  const goto = f.bot.pathfinder.goto;
  f.bot.pathfinder.goto = async (goal) => {
    if (goal.trackedEntity) return goto(goal);
    const { allowSprinting, allowParkour, canPlace } = f.bot.pathfinder.defaultMoveSettings;
    movementOptions.push({ allowSprinting, allowParkour, canPlace });
    if (movementOptions.length === 1) {
      walking = true;
      await new Promise(resolve => { release = resolve; });
    } else {
      f.bot.entity.position = new Vec3(2.5, 64, 0.5);
    }
  };
  f.work.enqueue({ kind: "forest", count: 1, radius: 8, scaffold: false });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(stopped, 1);
  assert.deepEqual(movementOptions, Array.from({ length: 2 }, () =>
    ({ allowSprinting: false, allowParkour: false, canPlace: false })));
  assert.deepEqual(f.dug.map(({ name }) => name), ["oak_leaves", "oak_log"]);
  assert.equal(f.bot.pathfinder.defaultMoveSettings.allowSprinting, true);
  assert.equal(f.bot.pathfinder.defaultMoveSettings.allowParkour, true);
});

test("forest retreats to its footing when the approach stalls on leaves", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.work.settings.moveTimeoutMs = 30;
  f.work.settings.maxAttempts = 1;
  f.put("dirt", 0, 63);
  f.put("spruce_leaves", 2, 67);
  f.put("spruce_log", 4, 71);
  f.bot.world = { raycast: () => null };
  let stopWalk;
  let returned = false;
  f.bot.pathfinder.stop = async () => stopWalk?.();
  f.bot.pathfinder.goto = async (goal) => {
    if (goal.x === 0 && goal.y === 64 && goal.z === 0) {
      returned = !f.bot.pathfinder.defaultMoveSettings.canPlace;
      f.bot.entity.position = new Vec3(0.5, 64, 0.5);
      return;
    }
    f.bot.entity.position = new Vec3(2.5, 68, 0.5);
    await new Promise((resolve) => { stopWalk = resolve; });
  };
  f.work.enqueue({ kind: "forest", radius: 16, scaffold: false });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(returned, true);
  assert.equal(f.bot.entity.position.y, 64);
  assert.equal(f.work.snapshot.history[0].outcome, "частично");
});

test("a stalled approach is stopped and skipped, and the next queued task still runs", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.work.settings.moveTimeoutMs = 30;
  f.put("dirt", 2);
  f.put("oak_log", 3);
  f.bot.canDigBlock = (block) => block.name !== "dirt";
  const goto = f.bot.pathfinder.goto;
  let stopPath,
    attempts = 0;
  f.bot.pathfinder.goto = async (goal) => {
    if (goal.x !== 2.5) return goto(goal);
    attempts++;
    await new Promise((resolve) => {
      stopPath = resolve;
    });
  };
  f.bot.pathfinder.stop = async () => stopPath?.();
  f.work.enqueue({ kind: "mine", blocks: "dirt", count: 1 });
  f.work.enqueue({ kind: "forest", count: 1 });
  await until(f, () => f.work.snapshot.history.length === 2);
  assert.equal(attempts, 4, "each target attempt includes one fresh walking retry");
  assert.equal(f.work.snapshot.history[0].outcome, "частично");
  assert.match(f.work.snapshot.history[0].reason, /подойти/);
  assert.equal(f.work.snapshot.history[1].mined, 1);
});

test("revisiting the same cells cannot keep a stalled route alive", async (t) => {
  let clock = 0;
  const f = fixture(undefined, { now: () => clock });
  t.after(() => f.work.dispose());
  f.work.settings.operationTimeoutMs = 10000;
  f.work.settings.moveTimeoutMs = 12000;
  f.put('dirt', 5);
  f.bot.canDigBlock = () => false;
  let release, step = 0;
  f.bot.pathfinder.goto = () => new Promise(resolve => { release = resolve; });
  f.bot.pathfinder.stop = async () => release?.();
  // Each lap takes nine seconds: the old eight-second visit expiry falsely
  // counted every new lap as progress, even though the bot never got closer.
  const timer = setInterval(() => {
    clock += 3000;
    f.bot.entity.position.x = 0.5 + (step++ % 3);
  }, 210);
  t.after(() => clearInterval(timer));
  f.work.enqueue({ kind: 'mine', blocks: 'dirt', count: 1, routeDig: false });
  await until(f, () => f.work.snapshot.history.length === 1, 6000);
  assert.equal(f.work.snapshot.history[0].outcome, 'частично');
  assert.match(f.work.snapshot.history[0].reason, /подойти/);
});

test('a failed mining approach replans on foot before breaking an obstacle', async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.put('stone', 1);
  f.put('coal_ore', 6);
  f.items.push(f.item('diamond_pickaxe'));
  let approaches = 0;
  const pickup = f.bot.pathfinder.goto;
  f.bot.pathfinder.goto = async goal => {
    if (goal.trackedEntity) return pickup(goal);
    approaches++;
    if (approaches === 1) throw new NavigationError('recovery', 'stale corner approach');
    assert.equal(f.bot.pathfinder.defaultMoveSettings.canDig, false);
    assert.equal(f.bot.pathfinder.defaultMoveSettings.canPlace, false);
    f.bot.entity.position.x = 4.5;
  };
  f.bot.canDigBlock = block => block.position.distanceTo(f.bot.entity.position) < 4;
  f.work.enqueue({ kind: 'mine', blocks: 'coal_ore', radius: 8, count: 1 });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(approaches, 2);
  assert.deepEqual(f.dug.map(block => block.name), ['coal_ore']);
  assert.equal(f.bot.pathfinder.defaultMoveSettings.canDig, f.originalSettings.canDig);
});

test('delivery reacquires a distant owner at the last seen position and returns', async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  const origin = f.bot.entity.position.clone();
  const owner = { position: new Vec3(90.5, 64, 0.5), isValid: true };
  f.bot.launcherOwnerName = 'Owner';
  f.bot.players = { Owner: { entity: owner } };
  f.bot.emit('physicsTick');
  f.bot.players.Owner.entity = null;
  f.items.push(f.item('diamond'));
  let visible = false, delivered = 0;
  const legs = [];
  f.bot.pathfinder.goto = async goal => {
    legs.push(goal.trackedEntity ? 'owner' : goal.x === owner.position.x ? 'anchor' : 'return');
    if (goal.trackedEntity) f.bot.entity.position = owner.position.clone();
    else if (goal.x === owner.position.x) {
      assert.equal(delivered, 0);
      f.bot.entity.position = owner.position.clone();
      visible = true;
    } else f.bot.entity.position = origin.clone();
  };
  f.bot.lookAt = async () => {};
  f.bot.tossStack = async () => { assert.equal(visible, true); delivered++; };
  await f.work.deliver(() => visible ? owner : null);
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.deepEqual(legs, ['anchor', 'owner', 'return']);
  assert.equal(delivered, 1);
  assert.ok(f.bot.entity.position.equals(origin));
  assert.equal(f.work.snapshot.history[0].outcome, 'готово');
});

test('delivery never reuses an owner position from another dimension', async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.bot.launcherOwnerName = 'Owner';
  f.bot.players = { Owner: { entity: { position: new Vec3(90, 64, 0), isValid: true } } };
  f.bot.emit('physicsTick');
  f.bot.players.Owner.entity = null;
  f.bot.game.dimension = 'the_nether';
  f.items.push(f.item('diamond'));
  await assert.rejects(f.work.deliver(() => null), /Владелец/);
});

test("batch chopping stops as soon as the inventory fills", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  for (let y = 64; y <= 66; y++) f.put("spruce_log", 2, y);
  const dig = f.bot.dig;
  f.bot.dig = async (...args) => {
    await dig(...args);
    f.setSlots(2);
  };
  f.work.enqueue({ kind: "forest", count: 3 });
  await until(f, () => f.work.snapshot.phase === "paused");
  assert.match(f.work.snapshot.reason, /Инвентарь/);
  assert.equal(f.work.snapshot.active.mined, 1);
  assert.equal(f.dug.length, 1);
});

test("batched digging still tracks a delayed drop from an earlier block", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.put("oak_log", 2);
  f.put("oak_log", 6);
  const emit = f.bot.emit.bind(f.bot);
  f.bot.emit = (name, ...args) => {
    if (name === "itemDrop" && args[0].position.x === 2.5) {
      setTimeout(() => emit(name, ...args), 5);
      return true;
    }
    return emit(name, ...args);
  };
  const dig = f.bot.dig;
  f.bot.dig = async (...args) => {
    await dig(...args);
    if (args[0].position.x === 6) await delay(15);
  };
  f.work.enqueue({ kind: "forest", count: 2 });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.work.snapshot.history[0].collected, 2);
});

test("health interruption on the way back resumes the return, without delivering twice", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.items.push(f.item("spruce_log"));
  const owner = { position: f.bot.entity.position.clone(), isValid: true };
  let approaches = 0,
    returns = 0,
    tosses = 0;
  f.bot.lookAt = async () => {};
  f.bot.tossStack = async () => {
    tosses++;
  };
  f.bot.pathfinder.goto = async (goal) => {
    if (goal.trackedEntity === owner) approaches++;
    else if (++returns === 1) {
      f.bot.health = 6;
      f.bot.emit("physicsTick");
    }
  };
  await f.work.deliver(() => owner);
  await until(f, () => f.work.snapshot.phase === "paused");
  assert.equal(tosses, 1);
  f.bot.health = 10;
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(approaches, 1);
  assert.equal(returns, 2);
  assert.equal(tosses, 1);
});

test("an explicit owner pause remains after health recovers", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.bot.health = 6;
  f.put("dirt", 2);
  f.work.enqueue({ kind: "mine", blocks: "dirt", count: 1 });
  await until(f, () => f.work.snapshot.phase === "paused");
  f.work.pause();
  f.bot.health = 20;
  for (let i = 0; i < 10; i++) {
    f.bot.emit("physicsTick");
    await delay(2);
  }
  assert.equal(f.dug.length, 0);
  assert.equal(f.work.snapshot.phase, "paused");
  assert.match(f.work.snapshot.reason, /владельца/);
});

test("mining scans deep below its horizontal radius and honours explicit heights", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.items.push(f.item("iron_pickaxe"));
  f.put("diamond_ore", 2, -40);
  f.put("diamond_ore", 20, -40);
  f.put("diamond_ore", 2, 50);
  f.work.enqueue({ kind: "mine", blocks: "diamond", radius: 8, count: 1, minY: -50, maxY: -30 });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.dug.length, 1);
  assert.equal(f.dug[0].position.y, -40);
  assert.equal(f.dug[0].position.x, 2);
});

test("a survival interruption between physics ticks cannot leave an inactive move state", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.items.push(f.item("iron_axe"));
  f.put("spruce_log", 2);
  const dig = f.bot.dig;
  let attempts = 0;
  f.bot.dig = async (...args) => {
    if (++attempts === 1) {
      f.bot.launcherSurvival = { busy: true };
      await Promise.resolve();
      throw new gathering.Interrupted();
    }
    return dig(...args);
  };
  f.work.enqueue({ kind: "forest", count: 1 });
  await until(f, () => f.work.snapshot.phase === "paused");
  f.bot.launcherSurvival.busy = false;
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.work.snapshot.history[0].mined, 1);
});

test("queue edits preserve the active job and cancelling it runs the reordered queue", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.put("dirt", 2);
  f.put("oak_log", 3);
  f.work.pause();
  f.bot.health = 6;
  const first = f.work.enqueue({ kind: "mine", blocks: "dirt", count: 1 });
  await until(f, () => f.work.snapshot.phase === "paused");
  const second = f.work.enqueue({ kind: "forest", count: 1 });
  const third = f.work.enqueue({ kind: "collect" });
  const fourth = f.work.enqueue({ kind: "collect" });
  f.work.reorder(third, "up");
  f.work.remove(fourth);
  assert.equal(f.work.snapshot.active.id, first);
  assert.deepEqual(
    f.work.snapshot.queue.map((task) => task.id),
    [third, second],
  );
  assert.ok(f.work.snapshot.queue[1].names.includes("oak_log"));
  f.bot.health = 20;
  await f.work.cancel(first);
  await until(f, () => f.work.snapshot.history.length === 3);
  assert.deepEqual(
    f.work.snapshot.history.map((task) => task.id),
    [first, third, second],
  );
  assert.equal(f.work.snapshot.history[0].outcome, "отменено");
  assert.equal(f.work.snapshot.history[2].mined, 1);
});

function crewFor(hub, name) {
  return { request: async (op, input) => hub.handle(name, op, input), setBeat() {} };
}

test("a crew bot takes a free tree first and helps a staffed one only at the end", async (t) => {
  const hub = fleetCrew.createHub();
  const f = fixture(undefined, { crew: crewFor(hub, "a") });
  t.after(() => f.work.dispose());
  for (const y of [64, 65, 66]) {
    f.put("oak_log", 2, y);
    f.put("oak_log", -3, y);
  }
  // Another bot already works on the nearer tree.
  const task = f.work.validate({ kind: "forest", radius: 8 });
  const near = fleetCrew.groupSites(task, [new Vec3(2, 64, 0)], new Vec3(2, 64, 0), "overworld");
  hub.handle("b", "claim", { scope: fleetCrew.scopeOf(task), dim: "overworld", pos: { x: 2, y: 64, z: 0 },
    sites: [...near.values()].map(fleetCrew.siteSummary), zone: "column", zoneCap: 3 });
  f.work.enqueue({ kind: "forest", radius: 8, count: 0, scaffold: false });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.deepEqual(f.dug.slice(0, 3).map((v) => v.position.x), [-3, -3, -3]);
  assert.equal(f.dug.length, 6, "with nothing left to scout it helps finish the staffed tree");
  assert.equal(f.work.snapshot.history[0].outcome, "готово");
});

for (const held of [false, true]) test(`crew logging honours the lowest log beyond the scan batch with held=${held}`, async (t) => {
  const hub = fleetCrew.createHub();
  let blocked = 0;
  const f = fixture(undefined, { crew: {
    ...crewFor(hub, "a"),
    request(op, input) {
      const reply = hub.handle("a", op, input);
      if (op === "target" && !reply.pos) {
        blocked++;
        hub.handle("b", "target", { dim: "overworld", positions: [] });
      }
      return Promise.resolve(reply);
    },
  } });
  t.after(() => f.work.dispose());
  f.work.settings.scanLimit = 1;
  const top = f.put("oak_log", 3, 66);
  const bottom = f.put("oak_log", 3, 64);
  const adjacentSite = f.put("oak_log", 4, 65);
  if (held) hub.handle("b", "target", { dim: "overworld", positions: [bottom.position] });
  f.work.enqueue({ kind: "forest", count: 2, radius: 8, scaffold: false });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.deepEqual(f.dug.map(({ position }) => position), [bottom.position, top.position]);
  assert.equal(f.bot.blockAt(adjacentSite.position).name, "oak_log");
  assert.equal(blocked, held ? 1 : 0);
  assert.equal(f.work.snapshot.history[0].collected, 2);
});

for (const replant of [undefined, false]) test(
  replant === false ? "a forest step can leave the felled tree unplanted" : "a felled tree is replaced with a sapling of its kind",
  async (t) => {
  const f = fixture(undefined, { crew: crewFor(fleetCrew.createHub(), "a") });
  t.after(() => f.work.dispose());
  f.put("grass_block", 2, 63);
  f.put("birch_log", 2, 64);
  f.put("birch_log", 2, 65);
  f.items.push(f.item("birch_sapling"));
  const planted = [];
  f.bot.placeBlock = async (soil, face) => {
    planted.push({ soil: soil.position, face, held: f.bot.heldItem?.name });
    f.put("birch_sapling", soil.position.x, soil.position.y + 1, soil.position.z);
  };
  f.work.enqueue({ kind: "forest", radius: 8, count: 0, scaffold: false, replant });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.work.snapshot.history[0].mined, 2);
  assert.deepEqual(planted.map(({ soil, held }) => [soil.x, soil.y, held]),
    replant === false ? [] : [[2, 63, "birch_sapling"]]);
});

test("a quota that cuts only the stump keeps its planting site clear while the crown is standing", async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  f.put("grass_block", 2, 63);
  f.put("oak_log", 2, 64);
  const crown = f.put("oak_log", 2, 68);
  f.items.push(f.item("oak_sapling"));
  let placements = 0;
  f.bot.placeBlock = async () => { placements++; };
  f.work.enqueue({ kind: "forest", radius: 8, count: 1, scaffold: false });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.bot.blockAt(crown.position).name, "oak_log");
  assert.equal(f.bot.blockAt(new Vec3(2, 64, 0)).name, "air");
  assert.equal(placements, 0);
});

for (const [species, stock, count, replant, expected] of [
  ["spruce", 3, 0, true, 0],
  ["jungle", 4, 0, true, 4],
  ["dark_oak", 4, 0, true, 4],
  ["pale_oak", 4, 0, true, 4],
  ["spruce", 4, 0, false, 0],
  ["jungle", 4, 4, true, 0],
]) test(`2×2 replanting for ${species} with ${stock} saplings, count=${count}, replant=${replant}`, async (t) => {
  const f = fixture();
  t.after(() => f.work.dispose());
  const roots = [[2, 0], [3, 0], [2, 1], [3, 1]];
  for (const [x, z] of roots) {
    f.put("grass_block", x, 63, z);
    f.put(`${species}_log`, x, 64, z);
    f.put(`${species}_log`, x, 65, z);
  }
  const sapling = `${species}_sapling`;
  f.items.push({ ...f.item(sapling), count: 2 }, { ...f.item(sapling), count: stock - 2 });
  const planted = [];
  f.bot.placeBlock = async (soil, face) => {
    const { x, y, z } = soil.position.plus(face);
    assert.equal(f.bot.heldItem.name, sapling);
    assert.ok(f.bot.heldItem.count > 0);
    f.bot.heldItem.count--;
    f.put(sapling, x, y, z);
    planted.push(`${x},${z}`);
  };
  f.work.enqueue({ kind: "forest", radius: 8, count, scaffold: false, replant });
  await until(f, () => f.work.snapshot.history.length === 1);
  assert.equal(f.work.snapshot.history[0].mined, count || 8);
  assert.equal(f.work.snapshot.history[0].planted, expected);
  assert.deepEqual(planted.sort(), expected ? roots.map(pos => pos.join(",")).sort() : []);
});

test("a crew bot never routes through another bot's passage floor or the block under a player", async (t) => {
  let beat, onReply;
  const hub = fleetCrew.createHub();
  const crew = { request: async (op, input) => hub.handle("a", op, input),
    setBeat(source, reply) { beat = source; onReply = reply; } };
  const f = fixture(undefined, { crew });
  t.after(() => f.work.dispose());
  for (const x of [4, 5, 7]) f.put("stone", x, 63);
  f.put("iron_ore", 30, 40);
  f.items.push(f.item("iron_pickaxe"));
  // Another bot reports the floor of its staircase; a player stands on x=7.
  hub.handle("b", "beat", { pos: { x: 5, y: 64, z: 0 }, dim: "overworld", floors: ["5,63,0"] });
  onReply(hub.handle("a", "beat", beat()));
  f.bot.entities[50] = { id: 50, type: "player", username: "Other", isValid: true, position: new Vec3(7.5, 64, 0.5) };
  f.work.enqueue({ kind: "mine", blocks: "iron_ore", count: 1, radius: 40 });
  const cost = f.bot.pathfinder.defaultMoveSettings.exclusionAreasBreak.at(-1);
  const at = (x) => cost({ position: new Vec3(x, 63, 0) });
  assert.equal(at(4), 0, "ordinary stone may be dug for a route");
  assert.equal(at(5), 1000000, "another bot's passage floor is kept");
  assert.equal(at(7), 1000000, "the block under another player is kept");
  await f.work.stop();
});

test("with nothing loaded nearby a crew bot scouts unexplored chunks until it finds a tree", async (t) => {
  const hub = fleetCrew.createHub();
  const f = fixture(undefined, { crew: crewFor(hub, "a") });
  t.after(() => f.work.dispose());
  f.put("oak_log", 44, 64, 4);
  // A small server view distance: only blocks and chunks near the bot exist for it.
  const loaded = (x, z) => Math.hypot(x - f.bot.entity.position.x, z - f.bot.entity.position.z) <= 24;
  f.bot.world = { getColumn: (cx, cz) => (loaded(cx * 16 + 8, cz * 16 + 8) ? {} : null) };
  const findBlocks = f.bot.findBlocks;
  f.bot.findBlocks = (options) => findBlocks(options).filter((pos) => loaded(pos.x, pos.z));
  const goto = f.bot.pathfinder.goto;
  const walkOnly = [];
  f.bot.pathfinder.goto = async (goal) => {
    if (goal.constructor.name !== "GoalScout") return goto(goal);
    walkOnly.push(f.bot.pathfinder.defaultMoveSettings.canDig);
    assert.equal(goal.isEnd({ x: goal.x, y: -40, z: goal.z }), true, "height does not matter to a scout");
    f.bot.entity.position = new Vec3(goal.x + 0.5, 64, goal.z + 0.5);
  };
  f.work.enqueue({ kind: "forest", radius: 64, count: 0, scaffold: false });
  await until(f, () => f.work.snapshot.history.length === 1, 8000);
  assert.deepEqual(f.dug.map((v) => v.name), ["oak_log"]);
  assert.ok(walkOnly.length >= 1 && walkOnly.every((canDig) => canDig === false), "scouts walk before digging");
  assert.ok(f.events.some((event) => event.startsWith("Разведка")));
  assert.equal(f.work.snapshot.history[0].outcome, "готово");
});
