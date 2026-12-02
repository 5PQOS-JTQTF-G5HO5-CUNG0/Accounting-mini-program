const db = wx.cloud.database();
const app = getApp();
const {
  isValidCloudFileID,
  readProfileCache,
  saveProfileCache,
  clearProfileCache,
  saveTempToPersistent,
  cacheAvatarToLocal
} = require('../../utils/profileCache');
const {
  getCachedStats,
  markStatsDirty,
  shouldRefreshStats,
  loadStats
} = require('../../utils/statsService');
const {
  isRoomActive,
  isRoomExpired,
  getActiveRoom,
  clearActiveRoom,
  markRoomEndedSilently,
  closeOwnerOngoingRooms,
  findOwnerActiveRoom,
  verifyActiveRoom
} = require('../../utils/activeRoom');

const CODE_CHARS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const QR_CACHE_KEY = 'owner_qr_cache_v1';

function genCode(len) {
  const n = len || 4;
  let s = '';
  for (let i = 0; i < n; i++) {
    s += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  }
  return s;
}

function getCachedLocalQr(fileID) {
  if (!fileID) return '';
  try {
    const cache = wx.getStorageSync(QR_CACHE_KEY);
    if (!cache || cache.fileID !== fileID || !cache.localPath) return '';
    wx.getFileSystemManager().accessSync(cache.localPath);
    return cache.localPath;
  } catch (e) {
    return '';
  }
}

function cacheQrToLocal(fileID) {
  if (!fileID) return Promise.resolve('');
  const existing = getCachedLocalQr(fileID);
  if (existing) return Promise.resolve(existing);
  return new Promise(resolve => {
    wx.cloud.downloadFile({
      fileID: fileID,
      success: res => {
        if (!res.tempFilePath) {
          resolve('');
          return;
        }
        const fs = wx.getFileSystemManager();
        const targetPath = wx.env.USER_DATA_PATH + '/owner_qr.png';
        fs.saveFile({
          tempFilePath: res.tempFilePath,
          filePath: targetPath,
          success: saved => {
            const localPath = saved.savedFilePath || targetPath;
            try {
              wx.setStorageSync(QR_CACHE_KEY, { fileID: fileID, localPath: localPath });
            } catch (e) {}
            resolve(localPath);
          },
          fail: () => {
            // saveFile 失败时（如已存在同名文件），先删旧文件再试或退回 tempFilePath
            try {
              fs.unlinkSync(targetPath);
              fs.saveFile({
                tempFilePath: res.tempFilePath,
                filePath: targetPath,
                success: saved2 => {
                  const p = saved2.savedFilePath || targetPath;
                  try {
                    wx.setStorageSync(QR_CACHE_KEY, { fileID: fileID, localPath: p });
                  } catch (e) {}
                  resolve(p);
                },
                fail: () => resolve(res.tempFilePath)
              });
            } catch (e) {
              resolve(res.tempFilePath);
            }
          }
        });
      },
      fail: () => resolve('')
    });
  });
}

Page({
  data: {
    profileReady: false,
    profileDirty: false,
    nickname: '',
    avatarUrl: '',
    totalNetText: '0',
    winRate: '-',
    winCount: 0,
    loseCount: 0,
    joinCode: '',
    activeRoom: null
  },

  onLoad(options) {
    this.pendingEntry = this.parseEntry(options);
    this.inited = false;
    this.avatarFileID = '';
    this.avatarRetried = false;
    this.uploadingAvatar = false;

    // 冷启动 0ms 读取本地缓存，避免页面闪烁与白屏
    const cached = readProfileCache();
    const cachedStats = getCachedStats(cached && cached.openid ? cached.openid : '');
    const initPatch = {};
    if (cached && cached.nickname) {
      this.userId = cached.userId || '';
      this.avatarFileID = cached.avatarFileID || '';
      initPatch.profileReady = true;
      initPatch.nickname = cached.nickname;
      initPatch.avatarUrl = cached.avatarLocalPath || '';
      if (this.avatarFileID && !cached.avatarLocalPath) {
        cacheAvatarToLocal(this.avatarFileID).then(p => {
          if (p) this.setData({ avatarUrl: p });
        });
      }
    }
    if (cachedStats) {
      initPatch.totalNetText = cachedStats.indexNetText || '0';
      initPatch.winRate = cachedStats.indexWinRate || '-';
      initPatch.winCount = cachedStats.winCount || 0;
      initPatch.loseCount = cachedStats.loseCount || 0;
    }
    const cachedRoom = getActiveRoom(cached && cached.openid ? cached.openid : '');
    if (cachedRoom && cachedRoom.code) {
      initPatch.activeRoom = { code: cachedRoom.code, roomId: cachedRoom.roomId };
    }
    if (Object.keys(initPatch).length) {
      this.setData(initPatch);
    }
  },

  onShow() {
    if (this.inited) {
      this.syncLocalProfileOnShow();
      this.refreshActiveRoom(false);
      if (shouldRefreshStats(15000)) {
        this.refreshStats(true);
      } else {
        const s = getCachedStats(this.openid);
        if (s) {
          this.setData({
            totalNetText: s.indexNetText,
            winRate: s.indexWinRate,
            winCount: s.winCount,
            loseCount: s.loseCount
          });
        }
      }
    } else {
      this.init();
    }
  },

  syncLocalProfileOnShow() {
    if (this.data.profileDirty) return;
    const cached = readProfileCache();
    if (cached && cached.nickname && cached.nickname !== this.data.nickname) {
      this.setData({ nickname: cached.nickname });
    }
    // 切页返回兜底：若头像展示为空但有云端 fileID，立即用本地持久文件恢复
    if (this.avatarFileID && !this.data.avatarUrl) {
      this.avatarRetried = false;
      cacheAvatarToLocal(this.avatarFileID).then(p => {
        if (p) this.setData({ avatarUrl: p });
      });
    }
  },

  parseEntry(options) {
    if (!options) return null;
    if (options.room) {
      return { type: 'code', value: String(options.room).toUpperCase() };
    }
    if (options.scene) {
      const scene = decodeURIComponent(options.scene);
      const u = scene.match(/U=([A-Za-z0-9]+)/i);
      if (u) return { type: 'owner', value: u[1].toUpperCase() };
      const c = scene.match(/C=([A-Za-z0-9]+)/i);
      if (c) return { type: 'code', value: c[1].toUpperCase() };
    }
    return null;
  },

  async init() {
    try {
      const openid = await app.getOpenId();
      this.openid = openid;
      this.inited = true;
      await this.loadProfile();
      // 首页与战绩页共享同一份预加载：后台拉取完整战绩，不阻塞扫码进房
      this.refreshStats(false);
      if (this.pendingEntry) {
        if (this.data.profileReady) {
          const entry = this.pendingEntry;
          this.pendingEntry = null;
          this.handleEntry(entry);
        } else {
          wx.showToast({
            title: '请先填写并保存头像昵称，保存后自动进房',
            icon: 'none',
            duration: 2500
          });
        }
      } else if (this.data.profileReady) {
        // 被微信回收后台后冷启动：若仍有进行中的房间，自动无感跳回
        this.refreshActiveRoom(true);
      }
    } catch (e) {
      wx.showToast({
        title: '云函数 login 未部署，请按 README 部署云函数',
        icon: 'none',
        duration: 3000
      });
    }
  },

  async refreshActiveRoom(autoEnter) {
    if (!this.openid) return;
    const active = await verifyActiveRoom(this.openid);
    this.setData({ activeRoom: active || null });
    if (autoEnter && active && active.code) {
      wx.navigateTo({ url: '/pages/room/room?code=' + active.code });
    }
  },

  rejoinActiveRoom() {
    const active = this.data.activeRoom;
    if (!active || !active.code) return;
    this.enterRoom(active.code);
  },

  handleEntry(entry) {
    if (!entry || !entry.value) return;
    if (entry.type === 'owner') {
      this.enterRoomByOwnerKey(entry.value);
    } else if (entry.type === 'code') {
      this.enterRoom(entry.value);
    }
  },

  async loadProfile() {
    const res = await db.collection('users').where({ openid: this.openid }).limit(1).get();
    if (res.data.length) {
      const u = res.data[0];
      this.userId = u._id;
      this.ownerQrKey = u.qrKey || '';
      this.ownerQrFileID = u.qrFileID || '';
      this.ownerQrLocalPath = getCachedLocalQr(this.ownerQrFileID);
      // 已有云端专属码但本机还没缓存图时，静默下载缓存到本地供下次 0ms 秒出
      if (this.ownerQrFileID && !this.ownerQrLocalPath) {
        cacheQrToLocal(this.ownerQrFileID).then(p => {
          if (p) this.ownerQrLocalPath = p;
        });
      }

      const nickname = u.nickname || '';
      const cloudAvatar = isValidCloudFileID(u.avatarFileID) ? u.avatarFileID : '';
      this.avatarFileID = cloudAvatar;
      this.avatarRetried = false;

      const cached = readProfileCache();
      const localAvatar =
        cloudAvatar && cached && cached.avatarFileID === cloudAvatar && cached.avatarLocalPath
          ? cached.avatarLocalPath
          : '';

      saveProfileCache({
        openid: this.openid,
        userId: u._id,
        nickname: nickname,
        avatarFileID: cloudAvatar,
        avatarLocalPath: localAvatar
      });

      this.setData({
        profileReady: !!nickname,
        nickname: nickname,
        avatarUrl: localAvatar
      });

      if (cloudAvatar && !localAvatar) {
        cacheAvatarToLocal(cloudAvatar).then(p => {
          if (p && this.avatarFileID === cloudAvatar && !this.data.profileDirty) {
            this.setData({ avatarUrl: p });
          }
        });
      }
    } else {
      this.userId = '';
      this.avatarFileID = '';
      clearProfileCache();
      if (!this.data.profileDirty) {
        this.setData({
          profileReady: false,
          nickname: '',
          avatarUrl: ''
        });
      }
    }
  },

  onAvatarError() {
    if (this.avatarFileID && !this.avatarRetried) {
      this.avatarRetried = true;
      cacheAvatarToLocal(this.avatarFileID, true).then(p => {
        if (p) {
          this.setData({ avatarUrl: p });
        } else {
          this.setData({ avatarUrl: '' });
        }
      });
      return;
    }
    this.setData({ avatarUrl: '' });
  },

  onChooseAvatar(e) {
    const temp = e && e.detail && e.detail.avatarUrl;
    if (!temp) return;
    if (!this.openid) {
      wx.showToast({ title: '正在初始化，请稍后再试', icon: 'none' });
      return;
    }
    this.uploadingAvatar = true;
    wx.showLoading({ title: '上传头像中' });
    wx.cloud.uploadFile({
      cloudPath: 'avatars/' + this.openid + '_' + Date.now() + '.png',
      filePath: temp,
      success: up => {
        if (!up || !isValidCloudFileID(up.fileID)) {
          wx.showToast({ title: '头像上传失败，请重试', icon: 'none' });
          return;
        }
        this.avatarFileID = up.fileID;
        this.avatarRetried = false;
        saveTempToPersistent(temp).then(localPath => {
          this.setData({
            avatarUrl: localPath || temp,
            profileDirty: true
          });
        });
      },
      fail: () => {
        wx.showToast({ title: '头像上传失败，请重试', icon: 'none' });
      },
      complete: () => {
        this.uploadingAvatar = false;
        wx.hideLoading();
      }
    });
  },

  onNicknameInput(e) {
    const val = (e && e.detail && e.detail.value) || '';
    if (val === this.data.nickname) return;
    this.setData({ nickname: val, profileDirty: true });
  },

  async saveProfile() {
    if (this.uploadingAvatar) {
      wx.showToast({ title: '头像上传中，请稍候', icon: 'none' });
      return;
    }
    const nickname = (this.data.nickname || '').trim();
    if (!nickname) {
      wx.showToast({ title: '请先填写昵称', icon: 'none' });
      return;
    }
    const avatarFileID = isValidCloudFileID(this.avatarFileID) ? this.avatarFileID : '';
    try {
      if (this.userId) {
        await db.collection('users').doc(this.userId).update({
          data: { nickname: nickname, avatarFileID: avatarFileID }
        });
      } else {
        const add = await db.collection('users').add({
          data: { openid: this.openid, nickname: nickname, avatarFileID: avatarFileID, createdAt: db.serverDate() }
        });
        this.userId = add._id;
      }
      saveProfileCache({
        openid: this.openid,
        userId: this.userId,
        nickname: nickname,
        avatarFileID: avatarFileID,
        avatarLocalPath:
          avatarFileID && this.data.avatarUrl && this.data.avatarUrl.indexOf(wx.env.USER_DATA_PATH) === 0
            ? this.data.avatarUrl
            : ''
      });
      this.setData({ profileReady: true, profileDirty: false, nickname: nickname });
      markStatsDirty();
      wx.showToast({ title: '已保存', icon: 'success' });

      // 若是新用户扫码/点分享进入，保存资料后直接自动进房
      if (this.pendingEntry) {
        const entry = this.pendingEntry;
        this.pendingEntry = null;
        this.handleEntry(entry);
      }
    } catch (e) {
      wx.showToast({ title: '保存失败', icon: 'none' });
    }
  },

  async refreshStats(force) {
    if (!this.openid) return;
    try {
      const stats = await loadStats(this.openid, {
        force: !!force,
        userProfile: {
          nickname: this.data.nickname,
          avatarFileID: this.avatarFileID || ''
        }
      });
      if (!stats) return;
      this.setData({
        totalNetText: stats.indexNetText,
        winRate: stats.indexWinRate,
        winCount: stats.winCount,
        loseCount: stats.loseCount
      });
    } catch (e) {}
  },

  onCodeInput(e) {
    this.setData({ joinCode: e.detail.value.toUpperCase() });
  },

  async createRoom() {
    if (!this.checkProfile() || this.creatingRoom) return;
    this.creatingRoom = true;
    wx.showLoading({ title: '检查房间中' });
    try {
      const existing = await findOwnerActiveRoom(this.openid);
      if (existing && existing.code) {
        wx.hideLoading();
        this.creatingRoom = false;
        wx.showModal({
          title: '你有进行中的牌局',
          content: '房号 ' + existing.code + ' 尚未结束，要回到原房间，还是结束旧房开新房？',
          cancelText: '回到原房',
          confirmText: '开新房',
          success: res => {
            if (res.confirm) {
              this.doCreateRoom();
            } else if (res.cancel) {
              this.enterRoom(existing.code);
            }
          }
        });
        return;
      }
      await this.doCreateRoom(true);
    } catch (e) {
      wx.hideLoading();
      this.creatingRoom = false;
      wx.showToast({ title: '开房失败，请检查云函数', icon: 'none' });
    }
  },

  async doCreateRoom(alreadyLocked) {
    if (!alreadyLocked) {
      if (this.creatingRoom) return;
      this.creatingRoom = true;
    }
    wx.showLoading({ title: '开房中' });
    try {
      const code = genCode(4);
      const cachedFileID = this.ownerQrFileID || '';
      const cachedLocalPath = cachedFileID ? (this.ownerQrLocalPath || getCachedLocalQr(cachedFileID)) : '';

      const add = await db.collection('rooms').add({
        data: {
          code: code,
          ownerOpenid: this.openid,
          status: 'ongoing',
          qrFileID: cachedFileID,
          createdAt: db.serverDate()
        }
      });
      const roomId = add._id;

      // 后台静默把房主名下所有旧的 ongoing 房间收口为 ended，彻底杜绝僵尸房
      closeOwnerOngoingRooms(this.openid, roomId);

      const ownerDoc = {
        roomId: roomId,
        openid: this.openid,
        nickname: this.data.nickname,
        avatarFileID: this.avatarFileID || ''
      };

      // 房主入房异步后台执行，不阻塞进房和弹窗
      const memberPromise = db.collection('members').add({
        data: Object.assign({}, ownerDoc, { joinedAt: db.serverDate() })
      }).then(res => res._id).catch(() => '');

      // 仅首次开房按需生成房主专属固定二维码，永久存入 users.qrFileID 与本地缓存；
      // 之后每次开房直接复用，0 次云函数调用、0ms 秒出
      let qrPromise = null;
      if (!cachedFileID) {
        const qrKey = this.ownerQrKey || genCode(8);
        this.ownerQrKey = qrKey;
        qrPromise = wx.cloud.callFunction({
          name: 'qrcode',
          data: { scene: 'U=' + qrKey }
        }).then(qr => {
          const fileID = qr && qr.result && qr.result.fileID ? qr.result.fileID : '';
          if (fileID) {
            this.ownerQrFileID = fileID;
            if (this.userId) {
              db.collection('users').doc(this.userId).update({
                data: { qrKey: qrKey, qrFileID: fileID }
              }).catch(() => {});
            }
            db.collection('rooms').doc(roomId).update({
              data: { qrFileID: fileID }
            }).catch(() => {});
            cacheQrToLocal(fileID).then(p => {
              if (p) this.ownerQrLocalPath = p;
            });
          }
          return fileID;
        }).catch(() => '');
      }

      app.globalData.preloadRoom = {
        code: code,
        room: {
          _id: roomId,
          code: code,
          ownerOpenid: this.openid,
          status: 'ongoing',
          qrFileID: cachedFileID
        },
        qrLocalPath: cachedLocalPath,
        owner: ownerDoc,
        memberPromise: memberPromise,
        qrPromise: qrPromise
      };

      wx.hideLoading();
      this.creatingRoom = false;
      wx.navigateTo({ url: '/pages/room/room?code=' + code + '&new=1' });
    } catch (e) {
      wx.hideLoading();
      this.creatingRoom = false;
      wx.showToast({ title: '开房失败，请检查云函数', icon: 'none' });
    }
  },

  scanJoin() {
    if (!this.checkProfile()) return;
    wx.scanCode({
      onlyFromCamera: false,
      success: res => {
        const entry = this.parseScan(res) || this.parseEntry({ scene: res.path ? this.getSceneFromPath(res.path) : '' });
        if (entry) {
          this.handleEntry(entry);
        } else {
          wx.showToast({ title: '不是有效的房间码', icon: 'none' });
        }
      }
    });
  },

  getSceneFromPath(path) {
    const m = decodeURIComponent(path || '').match(/scene=([^&]+)/);
    return m ? m[1] : '';
  },

  parseScan(res) {
    const sources = [res.result, res.path];
    for (let i = 0; i < sources.length; i++) {
      const s = sources[i];
      if (!s) continue;
      let text = s;
      try {
        text = decodeURIComponent(s);
      } catch (e) {}
      const u = text.match(/U=([A-Za-z0-9]+)/i);
      if (u) return { type: 'owner', value: u[1].toUpperCase() };
      const c = text.match(/C=([A-Za-z0-9]+)/i) || text.match(/room=([A-Za-z0-9]+)/i);
      if (c) return { type: 'code', value: c[1].toUpperCase() };
    }
    return null;
  },

  async enterRoomByOwnerKey(qrKey) {
    if (!this.checkProfile()) return;
    wx.showLoading({ title: '查找房间中' });
    try {
      const uRes = await db.collection('users').where({ qrKey: qrKey }).limit(1).get();
      if (!uRes.data.length || !uRes.data[0].openid) {
        wx.hideLoading();
        wx.showToast({ title: '无效的邀请二维码', icon: 'none' });
        return;
      }
      const ownerOpenid = uRes.data[0].openid;
      const rRes = await db.collection('rooms')
        .where({ ownerOpenid: ownerOpenid, status: 'ongoing' })
        .orderBy('createdAt', 'desc')
        .limit(1)
        .get();
      wx.hideLoading();
      const latestRoom = rRes.data && rRes.data[0];
      if (!isRoomActive(latestRoom)) {
        if (latestRoom && latestRoom.ownerOpenid === this.openid && isRoomExpired(latestRoom)) {
          markRoomEndedSilently(latestRoom._id);
        }
        wx.showToast({ title: '房主当前没有进行中的房间', icon: 'none' });
        return;
      }
      this.enterRoom(latestRoom.code);
    } catch (e) {
      wx.hideLoading();
      wx.showToast({ title: '查找房间失败', icon: 'none' });
    }
  },

  codeJoin() {
    const code = (this.data.joinCode || '').trim().toUpperCase();
    if (code.length < 4) {
      wx.showToast({ title: '请输入 4 位房号', icon: 'none' });
      return;
    }
    this.enterRoom(code);
  },

  checkProfile() {
    if (!this.data.profileReady) {
      wx.showToast({ title: '请先填写并保存头像昵称', icon: 'none' });
      return false;
    }
    return true;
  },

  async enterRoom(code) {
    if (!this.checkProfile()) return;
    wx.showLoading({ title: '进房中' });
    try {
      const res = await db.collection('rooms')
        .where({ code: code, status: 'ongoing' })
        .orderBy('createdAt', 'desc')
        .limit(1)
        .get();
      const room = res.data && res.data[0];
      if (!isRoomActive(room)) {
        wx.hideLoading();
        if (room && room.ownerOpenid === this.openid && isRoomExpired(room)) {
          markRoomEndedSilently(room._id);
        }
        if (this.data.activeRoom && this.data.activeRoom.code === code) {
          clearActiveRoom();
          this.setData({ activeRoom: null });
        }
        wx.showToast({ title: '房间不存在或已结束', icon: 'none' });
        return;
      }
      const my = await db.collection('members').where({ roomId: room._id, openid: this.openid }).count();
      if (my.total === 0) {
        await db.collection('members').add({
          data: {
            roomId: room._id,
            openid: this.openid,
            nickname: this.data.nickname,
            avatarFileID: this.avatarFileID || '',
            joinedAt: db.serverDate()
          }
        });
      }
      wx.hideLoading();
      wx.navigateTo({ url: '/pages/room/room?code=' + code });
    } catch (e) {
      wx.hideLoading();
      wx.showToast({ title: '进房失败', icon: 'none' });
    }
  },

  goStats() {
    wx.switchTab({ url: '/pages/stats/stats' });
  },

  onShareAppMessage() {
    return {
      title: '聚会小本子，随手记一记',
      path: '/pages/index/index'
    };
  }
});
