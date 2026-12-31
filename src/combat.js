const armorRank = /diamond/;
function dist(a,b) { return a.position.distanceTo(b.position); }

export function installCombat(bot) {
  let current = null;
  async function equipBest(target) {
    const inv = bot.inventory.items();
    const shieldUp = target.metadata?.some(x => x === 1) || target.equipment?.[1]?.name === 'shield';
    const preferred = shieldUp ? /_axe$/ : /_sword$/;
    const weapon = inv.filter(i => preferred.test(i.name)).sort((a,b) => score(b.name)-score(a.name))[0] || inv.find(i => /_(axe|sword)$/.test(i.name));
    if (weapon && bot.heldItem?.type !== weapon.type) await bot.equip(weapon, 'hand').catch(() => {});
    if (dist(bot.entity,target) >= 5 || target.position.y > bot.entity.position.y + 2) {
      const ranged = inv.find(i => i.name === 'bow' || i.name === 'crossbow');
      const ammo = inv.some(i => i.name === 'arrow');
      if (ranged && ammo) await bot.equip(ranged, 'hand').catch(() => {});
    }
  }
  function score(n) {
    const material = n.match(/netherite|diamond|iron|stone|gold|wood/)?.[0];
    return ({ netherite: 6, diamond: 5, iron: 4, stone: 3, gold: 2, wood: 1 })[material] || 0;
  }
  async function attack(target) {
    if (!target?.isValid || !bot.entity) { bot.pvp.stop(); current = null; return false; }
    current = target;
    await equipBest(target);
    const d = dist(bot.entity,target);
    const held = bot.heldItem?.name || '';
    const ranged = /bow|crossbow/.test(held) && (d >= 5 || target.position.y > bot.entity.position.y + 2);
    if (ranged) {
      bot.pvp.stop();
      try {
        const lead = target.position.offset((target.velocity?.x||0)*0.4, (target.velocity?.y||0)*0.3, (target.velocity?.z||0)*0.4);
        await bot.lookAt(lead.offset(0, target.height * 0.7, 0), true);
        if (held === 'bow') { await bot.activateItem(); await new Promise(r=>setTimeout(r, Math.min(900, 250 + d*22))); await bot.deactivateItem(); }
        else { await bot.activateItem(); await new Promise(r=>setTimeout(r,450)); await bot.deactivateItem(); }
      } catch {}
      return true;
    }
    if (d < 4.5) {
      // Brief jump timing creates ordinary vanilla critical-hit opportunities.
      if (bot.entity.onGround) bot.setControlState('jump', true);
      bot.pvp.attack(target);
    } else bot.pvp.attack(target);
    return true;
  }
  function stop() { bot.pvp.stop(); bot.setControlState('jump', false); current = null; }
  return { attack, stop, get target() { return current; } };
}
