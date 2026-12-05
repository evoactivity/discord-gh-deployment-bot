// Run by Docker's HEALTHCHECK. Exits 0 when the bot is checking GitHub on schedule, 1 when it is not.
import process from 'node:process';
import { checkHeartbeat, heartbeatPath } from './heartbeat.ts';

const result = checkHeartbeat(heartbeatPath(process.env.DATABASE_PATH ?? 'data/bot.sqlite'), new Date());

console.log(result.reason);
process.exitCode = result.healthy ? 0 : 1;
