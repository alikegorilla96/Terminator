import pathfinderApi from 'mineflayer-pathfinder';
const { GoalFollow, GoalNear } = pathfinderApi.goals;

export function installChase(bot, { logger = console }) {
  let lastPos = null; let chasing = false; let watchdog = null; let lastPortal = null;
  function follow(entity) {
    if (!entity?.position) return;
    chasing = true;
    bot.pathfinder.setGoal(new GoalFollow(entity, 2), true);
  }
  function stop() { chasing = false; bot.pathfinder.setGoal(null); }
  async function stuckCheck() {
    if (!chasing || !bot.entity) return;
    const now = bot.entity.position;
    if (lastPos && now.distanceTo(lastPos) < 1.5) {
      const ahead = bot.blockAt(now.offset(Math.sin(bot.entity.yaw)*1.2, 0, -Math.cos(bot.entity.yaw)*1.2));
      if (ahead && ahead.boundingBox === 'block' && bot.canDigBlock(ahead)) bot.dig(ahead).catch(()=>{});
      else if (bot.inventory.items().some(i=>i.name==='cobblestone'||i.name==='dirt')) {
        const under=bot.blockAt(now.offset(0,-1,0));
        if (under) bot.placeBlock(under,{x:0,y:1,z:0}).catch(()=>{});
      }
    }
    lastPos=now.clone();
  }
  bot.on('entityGone', entity => {
    if (entity !== bot._trackedEntity || !entity.position) return;
    lastPortal = entity.position.clone();
    const portal = bot.findBlock({ matching: b => b.name === 'nether_portal' || b.name === 'end_portal', maxDistance: 64, point: lastPortal });
    if (portal) bot.pathfinder.setGoal(new GoalNear(portal.position.x,portal.position.y,portal.position.z,1));
    else logger.log('Runner left tracking range; cached last position', lastPortal);
  });
  watchdog=setInterval(stuckCheck,2000); watchdog.unref?.();
  return { follow, stop, setTarget(entity) { bot._trackedEntity=entity; }, get lastPortal(){return lastPortal;} };
}
