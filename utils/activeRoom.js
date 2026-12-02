const db = wx.cloud.database();

const ACTIVE_ROOM_KEY = 'active_room_v1';
const ROOM_EXPIRE_MS = 24 * 60 * 60 * 1000;

function toTimestamp(val) {
  if (!val) return 0;
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'number') return val;
  const d = new Date(val);
  return isNaN(d.getTime()) ? 0 : d.getTime();
}

function isRoomExpired(room) {
  if (!room) return true;
  const ts = toTimestamp(room.createdAt);
  if (!ts) return false;
  return Date.now() - ts > ROOM_EXPIRE_MS;
}

function isRoomActive(room) {
  return Boolean(room && room.status === 'ongoing' && !isRoomExpired(room));
}

function saveActiveRoom(info) {
  if (!info || !info.code || !info.roomId) return;
  try {
    wx.setStorageSync(ACTIVE_ROOM_KEY, {
      code: String(info.code).toUpperCase(),
      roomId: info.roomId,
      openid: info.openid || '',
      updatedAt: Date.now()
    });
  } catch (e) {}
}

function getActiveRoom(openid) {
  try {
    const cache = wx.getStorageSync(ACTIVE_ROOM_KEY);
    if (!cache || !cache.code || !cache.roomId) return null;
    if (openid && cache.openid && cache.openid !== openid) return null;
    if (cache.updatedAt && Date.now() - cache.updatedAt > ROOM_EXPIRE_MS) {
      clearActiveRoom();
      return null;
    }
    return cache;
  } catch (e) {
    return null;
  }
}

function clearActiveRoom() {
  try {
    wx.removeStorageSync(ACTIVE_ROOM_KEY);
  } catch (e) {}
}

function markRoomEndedSilently(roomId) {
  if (!roomId) return Promise.resolve();
  return db.collection('rooms').doc(roomId).update({
    data: { status: 'ended', endedAt: db.serverDate() }
  }).catch(() => {});
}

// 批量收口房主名下所有旧的 ongoing 房间（排除指定新房），防止残留僵尸房
async function closeOwnerOngoingRooms(openid, excludeRoomId) {
  if (!openid) return;
  try {
    const res = await db.collection('rooms')
      .where({ ownerOpenid: openid, status: 'ongoing' })
      .limit(20)
      .get();
    const list = (res.data || []).filter(r => r && r._id && r._id !== excludeRoomId);
    if (!list.length) return;
    await Promise.all(list.map(r => markRoomEndedSilently(r._id)));
  } catch (e) {}
}

// 查询房主当前 24 小时内仍在进行中的最新房间；若最新房已过期则顺手收口
async function findOwnerActiveRoom(openid) {
  if (!openid) return null;
  try {
    const res = await db.collection('rooms')
      .where({ ownerOpenid: openid, status: 'ongoing' })
      .orderBy('createdAt', 'desc')
      .limit(1)
      .get();
    if (!res.data.length) return null;
    const room = res.data[0];
    if (isRoomActive(room)) {
      return room;
    }
    // 最新房都已超 24 小时，后台静默收口所有过期旧房
    closeOwnerOngoingRooms(openid);
  } catch (e) {}
  return null;
}

async function verifyActiveRoom(openid) {
  if (!openid) return null;
  const cached = getActiveRoom(openid);
  if (!cached || !cached.roomId) return null;

  try {
    const [rRes, mRes] = await Promise.all([
      db.collection('rooms').where({ _id: cached.roomId, status: 'ongoing' }).limit(1).get(),
      db.collection('members').where({ roomId: cached.roomId, openid: openid }).count()
    ]);
    const room = rRes.data && rRes.data[0];
    if (room && mRes.total > 0 && isRoomActive(room)) {
      const code = String(room.code || cached.code || '').toUpperCase();
      if (code) {
        return {
          roomId: room._id,
          code: code,
          isOwner: room.ownerOpenid === openid
        };
      }
    }
    // 若房主本人检测到该房已超 24 小时，顺手在云端补标 ended
    if (room && room.ownerOpenid === openid && isRoomExpired(room)) {
      markRoomEndedSilently(room._id);
    }
    clearActiveRoom();
  } catch (e) {
    // 仅网络抖动时暂不误删，交由下次核验
  }
  return null;
}

module.exports = {
  ROOM_EXPIRE_MS,
  isRoomExpired,
  isRoomActive,
  saveActiveRoom,
  getActiveRoom,
  clearActiveRoom,
  markRoomEndedSilently,
  closeOwnerOngoingRooms,
  findOwnerActiveRoom,
  verifyActiveRoom
};
