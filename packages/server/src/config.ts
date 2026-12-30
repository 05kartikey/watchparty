export interface ServerConfig {
  host: string;
  port: number;
  maxRooms: number;
  maxMembersPerRoom: number;
  disconnectGraceMs: number;
  emptyRoomTtlMs: number;
  heartbeatIntervalMs: number;
  trustProxy: boolean;
  /** Rate limit for room creation / join attempts per IP per minute. */
  roomActionLimitPerMin: number;
  /** Rate limit for generic messages per socket per 5 seconds. */
  socketMsgLimitPer5s: number;
}

function readIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function loadServerConfig(): ServerConfig {
  return {
    host: process.env.HOST?.trim() || '127.0.0.1',
    port: readIntEnv('PORT', 8787, 0, 65535),
    maxRooms: readIntEnv('MAX_ROOMS', 500, 1, 50_000),
    maxMembersPerRoom: readIntEnv('MAX_MEMBERS_PER_ROOM', 50, 2, 500),
    disconnectGraceMs: readIntEnv('DISCONNECT_GRACE_MS', 20_000, 1000, 120_000),
    emptyRoomTtlMs: readIntEnv('EMPTY_ROOM_TTL_MS', 120_000, 5000, 600_000),
    heartbeatIntervalMs: readIntEnv('HEARTBEAT_INTERVAL_MS', 15_000, 2000, 60_000),
    trustProxy: process.env.TRUST_PROXY === 'true',
    roomActionLimitPerMin: readIntEnv('ROOM_ACTION_LIMIT_PER_MIN', 30, 5, 1000),
    socketMsgLimitPer5s: readIntEnv('SOCKET_MSG_LIMIT_PER_5S', 120, 10, 5000),
  };
}
