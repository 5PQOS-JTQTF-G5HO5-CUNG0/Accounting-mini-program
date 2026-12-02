const db = wx.cloud.database();
const { fmtNum, fmtSigned } = require('./util');
const { isValidCloudFileID } = require('./profileCache');

const STATS_CACHE_KEY = 'user_stats_cache_v1';

let memStats = null;
let memUpdatedAt = 0;
let statsDirty = false;
let inflightPromise = null;
let inflightOpenid = '';

function pad(n) {
  return n < 10 ? '0' + n : '' + n;
}

function toDate(val) {
  if (!val) return null;
  const d = val instanceof Date ? val : new Date(val);
  return isNaN(d.getTime()) ? null : d;
}

function formatMonthDayTime(d) {
  if (!d) return '--:--';
  return (
    pad(d.getMonth() + 1) +
    '-' +
    pad(d.getDate()) +
    ' ' +
    pad(d.getHours()) +
    ':' +
    pad(d.getMinutes())
  );
}

function round2(n) {
  return Math.round((n || 0) * 100) / 100;
}

async function fetchAll(collection) {
  const all = [];
  while (true) {
    const res = await db.collection(collection).skip(all.length).limit(20).get();
    all.push.apply(all, res.data);
    if (res.data.length < 20 || all.length >= 500) break;
  }
  return all;
}

function getCachedStats(openid) {
  if (memStats && (!openid || !memStats.openid || memStats.openid === openid)) {
    return memStats;
  }
  try {
    const cached = wx.getStorageSync(STATS_CACHE_KEY);
    if (cached && typeof cached === 'object') {
      if (!openid || !cached.openid || cached.openid === openid) {
        return cached;
      }
    }
  } catch (e) {}
  return null;
}

function markStatsDirty() {
  statsDirty = true;
}

function isStatsDirty() {
  return statsDirty;
}

function shouldRefreshStats(maxAgeMs) {
  if (!memStats || statsDirty) return true;
  return Date.now() - memUpdatedAt > (maxAgeMs || 30000);
}

function buildStats(myOpenid, myUser, records, rooms, members) {
  let nickname = (myUser && myUser.nickname) || '';
  const avatarFileID =
    myUser && isValidCloudFileID(myUser.avatarFileID) ? myUser.avatarFileID : '';

  const roomMap = {};
  rooms.forEach(r => {
    if (r && r._id) roomMap[r._id] = r;
  });

  const gameMap = {};
  const ensureGame = roomId => {
    if (!roomId) return null;
    if (!gameMap[roomId]) {
      gameMap[roomId] = {
        roomId: roomId,
        players: {},
        lastRecordAt: 0,
        hasRecords: false
      };
    }
    return gameMap[roomId];
  };

  const ensurePlayer = (game, openid, fallbackName) => {
    if (!openid) return null;
    if (!game.players[openid]) {
      game.players[openid] = {
        openid: openid,
        name: fallbackName || '玩家',
        net: 0
      };
    } else if (fallbackName) {
      game.players[openid].name = fallbackName;
    }
    return game.players[openid];
  };

  members.forEach(m => {
    if (!m || !m.roomId || !m.openid) return;
    const g = ensureGame(m.roomId);
    ensurePlayer(g, m.openid, m.nickname);
    if (m.openid === myOpenid && !nickname && m.nickname) {
      nickname = m.nickname;
    }
  });

  let streamWinCount = 0;
  let streamLoseCount = 0;
  let streamTotalNet = 0;

  records.forEach(raw => {
    if (!raw || !raw.roomId) return;
    const g = ensureGame(raw.roomId);
    g.hasRecords = true;

    const r = !raw.toOpenid && raw.openid
      ? Object.assign({}, raw, {
          toOpenid: raw.openid,
          toName: raw.nickname || '',
          fromOpenid: raw._openid || '',
          fromName: ''
        })
      : raw;

    const delta = r.delta || 0;
    const toP = ensurePlayer(g, r.toOpenid, r.toName);
    if (toP) {
      toP.net = round2(toP.net + delta);
      if (r.toOpenid === myOpenid && !nickname && r.toName) {
        nickname = r.toName;
      }
    }
    const fromP = ensurePlayer(g, r.fromOpenid, r.fromName);
    if (fromP) {
      fromP.net = round2(fromP.net - delta);
      if (r.fromOpenid === myOpenid && !nickname && r.fromName) {
        nickname = r.fromName;
      }
    }

    if (myOpenid) {
      let myDelta = 0;
      if (r.toOpenid === myOpenid) myDelta = round2(myDelta + delta);
      if (r.fromOpenid === myOpenid) myDelta = round2(myDelta - delta);
      if (myDelta > 0) {
        streamWinCount++;
        streamTotalNet = round2(streamTotalNet + myDelta);
      } else if (myDelta < 0) {
        streamLoseCount++;
        streamTotalNet = round2(streamTotalNet + myDelta);
      }
    }

    const recDate = toDate(r.createdAt);
    if (recDate && recDate.getTime() > g.lastRecordAt) {
      g.lastRecordAt = recDate.getTime();
    }
  });

  const myGames = [];
  Object.keys(gameMap).forEach(roomId => {
    const g = gameMap[roomId];
    if (!g.hasRecords) return;
    if (!myOpenid || !g.players[myOpenid]) return;

    const room = roomMap[roomId] || null;
    const myNet = round2(g.players[myOpenid].net);

    const timeDate =
      toDate(room && room.endedAt) ||
      toDate(room && room.createdAt) ||
      (g.lastRecordAt ? new Date(g.lastRecordAt) : null);

    const ts = timeDate ? timeDate.getTime() : 0;
    const year = timeDate ? String(timeDate.getFullYear()) : '更早';

    const others = Object.keys(g.players)
      .filter(id => id !== myOpenid)
      .map(id => g.players[id])
      .sort((a, b) => b.net - a.net);

    const othersText = others.length
      ? others.map(p => p.name + '(' + fmtNum(p.net) + ')').join('，')
      : '暂无其他牌友';

    let resultType = 'draw';
    let resultLabel = '平';
    if (myNet > 0) {
      resultType = 'win';
      resultLabel = '赢';
    } else if (myNet < 0) {
      resultType = 'lose';
      resultLabel = '输';
    }

    const roomCode = room && room.code ? String(room.code) : String(roomId).slice(-4);

    myGames.push({
      roomId: roomId,
      roomCode: roomCode,
      canOpenSettle: Boolean(room && room.code),
      year: year,
      ts: ts,
      timeText: formatMonthDayTime(timeDate),
      myNet: myNet,
      absScoreText: fmtNum(Math.abs(myNet)),
      resultType: resultType,
      resultLabel: resultLabel,
      othersText: othersText
    });
  });

  myGames.sort((a, b) => b.ts - a.ts);

  const totalNet = streamTotalNet;
  const winCount = streamWinCount;
  const loseCount = streamLoseCount;
  const totalCount = winCount + loseCount;
  const winRatePercent = totalCount > 0
    ? ((winCount / totalCount) * 100).toFixed(2).replace(/\.00$/, '') + '%'
    : '';
  const winRateText = winRatePercent || '0%';
  const indexWinRate = winRatePercent || '-';
  const totalNetText = totalNet > 0 ? '+' + fmtNum(totalNet) : fmtNum(totalNet);
  const indexNetText = totalCount > 0 ? fmtSigned(totalNet) : '0';

  const groupMap = {};
  const yearOrder = [];
  myGames.forEach(item => {
    if (!groupMap[item.year]) {
      groupMap[item.year] = [];
      yearOrder.push(item.year);
    }
    groupMap[item.year].push(item);
  });

  const yearGroups = yearOrder.map(year => ({
    year: year,
    items: groupMap[year]
  }));

  const finalName = nickname || '微信用户';
  return {
    openid: myOpenid || '',
    nickname: finalName,
    avatarFileID: avatarFileID,
    avatarChar: finalName.slice(0, 1),
    totalNet: totalNet,
    totalNetText: totalNetText,
    indexNetText: indexNetText,
    winCount: winCount,
    loseCount: loseCount,
    winRateText: winRateText,
    indexWinRate: indexWinRate,
    yearGroups: yearGroups,
    hasData: myGames.length > 0
  };
}

function loadStats(openid, options) {
  const opts = options || {};
  const force = !!opts.force;
  const userProfile = opts.userProfile || null;

  if (!force && inflightPromise && inflightOpenid === (openid || '')) {
    return inflightPromise;
  }

  const userPromise = userProfile
    ? Promise.resolve({ data: [userProfile] })
    : openid
      ? db.collection('users').where({ openid: openid }).limit(1).get().catch(() => ({ data: [] }))
      : Promise.resolve({ data: [] });

  inflightOpenid = openid || '';
  const p = Promise.all([
    userPromise,
    fetchAll('records'),
    fetchAll('rooms').catch(() => []),
    fetchAll('members').catch(() => [])
  ])
    .then(([userRes, records, rooms, members]) => {
      const myUser = (userRes.data && userRes.data[0]) || null;
      const result = buildStats(openid || '', myUser, records, rooms, members);
      memStats = result;
      memUpdatedAt = Date.now();
      statsDirty = false;
      try {
        wx.setStorageSync(STATS_CACHE_KEY, result);
      } catch (e) {}
      return result;
    })
    .finally(() => {
      if (inflightPromise === p) {
        inflightPromise = null;
        inflightOpenid = '';
      }
    });

  inflightPromise = p;
  return p;
}

module.exports = {
  getCachedStats,
  markStatsDirty,
  isStatsDirty,
  shouldRefreshStats,
  loadStats
};
