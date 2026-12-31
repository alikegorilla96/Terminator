const LOGS = new Set(['oak_log','spruce_log','birch_log','jungle_log','acacia_log','dark_oak_log','mangrove_log','cherry_log','crimson_stem','warped_stem']);
const FOOD = /beef|porkchop|mutton|chicken|rabbit|cod|salmon|bread|apple|carrot|potato|berry|melon/;

export function installSurvival(bot, { collectBlock }) {
  let clutching = false;
  let gathering = false;
  let lastClutch = 0;
  bot.on('health', () => {
    if (bot.health === 0) bot.pathfinder?.setGoal(null);
  });
  bot.on('physicsTick', async () => {
    if (!bot.entity || clutching || Date.now() - lastClutch < 1500) return;
    const vy = bot.entity.velocity?.y ?? 0;
    if (vy > -0.35 || bot.entity.onGround) return;
    const pos = bot.entity.position;
    const below = bot.blockAt(pos.offset(0, -1, 0));
    if (!below || below.name === 'air') return;
    let fall = 0;
    for (let y = 1; y <= 8; y++) { const b = bot.blockAt(pos.offset(0, -y, 0)); if (b && b.name !== 'air') break; fall++; }
    if (fall < 4 || !bot.inventory.items().some(i => i.name === 'water_bucket')) return;
    clutching = true; lastClutch = Date.now();
    try {
      const bucket = bot.inventory.items().find(i => i.name === 'water_bucket');
      await bot.equip(bucket, 'hand');
      await bot.look(bot.entity.yaw, Math.PI / 2, true);
      const ground = bot.blockAt(pos.offset(0, -Math.max(1, fall), 0));
      if (ground) await bot.placeBlock(ground, { x: 0, y: 1, z: 0 });
      await new Promise(r => setTimeout(r, 350));
      const empty = bot.inventory.items().find(i => i.name === 'bucket');
      if (empty) { await bot.equip(empty, 'hand'); const water = bot.findBlock({ matching: b => b.name === 'water', maxDistance: 4 }); if (water) await bot.activateBlock(water); }
    } catch (e) { bot.emit('botLog', `Water clutch failed: ${e.message}`); } finally { clutching = false; }
  });
  bot.on('spawn', () => { if (bot.autoEat) bot.autoEat.enableAuto(); bot.armorManager?.equipAll?.().catch(() => {}); });

  async function gatherWork() {
    if (!bot.entity || bot.health <= 0) return false;
    const items = bot.inventory.items();
    if (!items.some(i => FOOD.test(i.name)) && bot.food < 18) {
      const animals = Object.values(bot.entities).filter(e => e.type === 'mob' && /cow|pig|sheep|chicken|rabbit/.test(e.name || '') && e.position);
      animals.sort((a,b) => bot.entity.position.distanceTo(a.position)-bot.entity.position.distanceTo(b.position));
      if (animals[0] && bot.entity.position.distanceTo(animals[0].position) < 20) { bot.pvp.attack(animals[0]); return true; }
    }
    const needsTools = !items.some(i => /_(pickaxe|axe|sword)$/.test(i.name));
    if (needsTools || items.filter(i => i.name === 'cobblestone' || i.name === 'dirt').reduce((n,i)=>n+i.count,0) < 24) {
      const log = bot.findBlock({ matching: b => LOGS.has(b.name), maxDistance: 48 });
      if (log) { try { await collectBlock.collect(log); return true; } catch {} }
      const stone = bot.findBlock({ matching: b => b.name === 'stone' || b.name === 'cobblestone', maxDistance: 32 });
      if (stone && items.some(i => /wooden_pickaxe/.test(i.name))) { try { await collectBlock.collect(stone); return true; } catch {} }
      const dirt = bot.findBlock({ matching: b => b.name === 'dirt', maxDistance: 24 });
      if (dirt) { try { await collectBlock.collect(dirt); return true; } catch {} }
    }
    if (!bot.findBlock({ matching: b => b.name === 'crafting_table', maxDistance: 5 })) {
      const tableItem = bot.inventory.items().find(i => i.name === 'crafting_table');
      if (tableItem) {
        const p = bot.entity.position.floored();
        searchSpot: for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
          const ground = bot.blockAt(p.offset(dx, -1, dz));
          const space = bot.blockAt(p.offset(dx, 0, dz));
          if (ground?.boundingBox === 'block' && space?.name === 'air') {
            try { await bot.equip(tableItem, 'hand'); await bot.placeBlock(ground, {x:0,y:1,z:0}); } catch {}
            break searchSpot;
          }
        }
      }
    }
    try { await craftAvailable(bot); } catch (e) { bot.emit('botLog', `Crafting: ${e.message}`); }
    return false;
  }
  async function gather() {
    if (gathering) return false;
    gathering = true;
    try { return await gatherWork(); } finally { gathering = false; }
  }
  return { gather };
}

async function craftAvailable(bot) {
  const table = bot.findBlock({ matching: b => b.name === 'crafting_table', maxDistance: 5 });
  const recipes = bot.recipesFor;
  const have = bot.inventory.items().reduce((m,i)=>(m[i.name]=(m[i.name]||0)+i.count,m),{});
  const plan = [
    ['planks', 4], ['stick', 4], ['crafting_table', 1], ['wooden_pickaxe',1], ['wooden_axe',1],
    ['stone_pickaxe',1], ['stone_axe',1], ['stone_sword',1], ['iron_pickaxe',1], ['iron_axe',1], ['iron_sword',1],
    ['shield',1], ['furnace',1], ['bread',3], ['leather_helmet',1], ['leather_chestplate',1],
    ['leather_leggings',1], ['leather_boots',1], ['iron_helmet',1], ['iron_chestplate',1], ['iron_leggings',1], ['iron_boots',1]
  ];
  for (const [name, count] of plan) {
    if ((have[name] || 0) >= count) continue;
    const type = bot.registry.itemsByName[name]?.id;
    if (type == null) continue;
    const available = recipes(type, null, 1);
    if (available.length) { await bot.craft(available[0], 1, table || undefined); return; }
  }
}
