const db = wx.cloud.database();
const app = getApp();
const { fmtSigned } = require('../../utils/util');
const { saveProfileCache } = require('../../utils/profileCache');
const { markStatsDirty } = require('../../utils/statsService');
const {
  isRoomExpired,
  saveActiveRoom,
  clearActiveRoom,
  markRoomEndedSilently
} = require('../../utils/activeRoom');

Page({
  data: {
    room: null,
    isOwner: false,
    memberCount: 0,
    members: [],
    showQr: false,
    qrLoading: false,
    qrLocalPath: '',
    showMe: false,
    myName: '',
    myAvatar: '',
    myNetText: '0',
    records: [],
    recordCount: 0,
    payTarget: null,
    payFrom: null,
    payAmount: ''
  },

  onLoad(options) {
    this.code = options.code || '';
    this.autoInvite = options.new === '1';
    this.openid = app.globalData.openid;

    // 命中开房预载数据：首帧直接渲染房间并立即弹出邀请窗
    const preload = app.globalData.preloadRoom;
    if (preload && preload.code === this.code) {
      app.globalData.preloadRoom = null;
      this.skipNextOnShow = true;
      this.initFromPreload(preload);
      return;
    }

    if (!this.openid) {
      app.getOpenId().then(id => {
        this.openid = id;
        this.load();
      }).catch(() => this.load());
    } else {
      this.load();
    }
  },

  initFromPreload(preload) {
    const room = preload.room;
    const owner = preload.owner;
    this.roomId = room._id;
    this.openid = this.openid || owner.openid;
    saveActiveRoom({ code: this.code, roomId: room._id, openid: this.openid });
    this.inviteShown = true;
    this.memberDocs = [Object.assign({ _id: '' }, owner)];
    this.recordDocs = [];
    this.memberSig = null;
    this.recordSig = null;

    this.setData({
      room: room,
      isOwner: true,
      showQr: true,
      qrLocalPath: preload.qrLocalPath || '',
      qrLoading: !room.qrFileID && !preload.qrLocalPath
    });
    this.applyData();

    // 启动实时监听与轮询兜底
    this.watchRoom();
    this.watchMembers();
    this.watchRecords();
    this.startDataPoll();

    // 房主写库完成后同步真实 member._id
    if (preload.memberPromise) {
      preload.memberPromise.then(memberId => {
        if (memberId && this.memberDocs.length && !this.memberDocs[0]._id) {
          this.memberDocs[0]._id = memberId;
          this.applyData();
        }
        this.fetchMembers();
      }).catch(() => {});
    }

    // 小程序码异步生成完成后立即回填
    if (preload.qrPromise) {
      preload.qrPromise.then(fileID => {
        if (fileID) {
          this.setData({
            'room.qrFileID': fileID,
            qrLoading: false
          });
        } else {
          this.setData({ qrLoading: false });
        }
      }).catch(() => {
        this.setData({ qrLoading: false });
      });
    }
  },

  onUnload() {
    this.closeWatchers();
  },

  closeWatchers() {
    this.clearRoomPoll();
    this.clearDataPoll();
    if (this.memberWatcher) {
      try { this.memberWatcher.close(); } catch (e) {}
      this.memberWatcher = null;
    }
    if (this.recordWatcher) {
      try { this.recordWatcher.close(); } catch (e) {}
      this.recordWatcher = null;
    }
    if (this.roomWatcher) {
      try { this.roomWatcher.close(); } catch (e) {}
      this.roomWatcher = null;
    }
  },

  onShow() {
    if (this.skipNextOnShow) {
      this.skipNextOnShow = false;
      return;
    }
    if (this.roomId) this.load();
  },

  async load() {
    try {
      const res = await db.collection('rooms')
        .where({ code: this.code })
        .orderBy('createdAt', 'desc')
        .limit(1)
        .get();
      if (!res.data.length) {
        clearActiveRoom();
        wx.showToast({ title: '房间不存在', icon: 'none' });
        setTimeout(() => wx.navigateBack(), 1200);
        return;
      }
      const room = res.data[0];
      this.roomId = room._id;
      this.setData({
        room: room,
        isOwner: room.ownerOpenid === this.openid
      });
      // 房间已结束或超过 24 小时惰性过期
      if ((room.status === 'ended' || isRoomExpired(room)) && !this.settledNavigating) {
        clearActiveRoom();
        if (room.status !== 'ended' && room.ownerOpenid === this.openid) {
          markRoomEndedSilently(room._id);
        }
        this.settledNavigating = true;
        if (room.status === 'ended') {
          wx.navigateTo({ url: '/pages/settle/settle?code=' + this.code });
        } else {
          const recCnt = await db.collection('records').where({ roomId: room._id }).count().catch(() => ({ total: 0 }));
          if (recCnt.total > 0) {
            wx.redirectTo({ url: '/pages/settle/settle?code=' + this.code });
          } else {
            wx.showToast({ title: '房间已超时自动结束', icon: 'none' });
            setTimeout(() => wx.navigateBack(), 1200);
          }
        }
        return;
      }
      saveActiveRoom({ code: this.code, roomId: room._id, openid: this.openid });
      this.closeWatchers();
      this.memberDocs = [];
      this.recordDocs = [];
      this.memberSig = null;
      this.recordSig = null;
      // 先主动拉一次首帧数据立即渲染，不等 watch 首次推送（可能几秒）
      await Promise.all([this.fetchMembers(), this.fetchRecords()]);
      this.watchRoom();
      this.watchMembers();
      this.watchRecords();
      this.startDataPoll();
      // 开房后自动弹邀请窗，仅首次，避免 onShow 重复弹
      if (this.autoInvite && !this.inviteShown) {
        this.inviteShown = true;
        this.showQr();
      }
    } catch (e) {
      wx.showToast({ title: '房间加载失败', icon: 'none' });
    }
  },

  // 监听房间状态：房主结算后，其他玩家自动跳到结算页
  watchRoom() {
    try {
      this.roomWatcher = db.collection('rooms').doc(this.roomId).watch({
        onChange: snapshot => {
          const doc = (snapshot && snapshot.docs && snapshot.docs[0]) || null;
          if (!doc || this.settledNavigating) return;
          if (
            doc.status !== this.data.room.status ||
            (doc.qrFileID && doc.qrFileID !== this.data.room.qrFileID)
          ) {
            this.setData({
              room: doc,
              qrLoading: doc.qrFileID ? false : this.data.qrLoading
            });
          }
          if (doc.status === 'ended') this.goSettle();
        },
        onError: () => this.startRoomPoll()
      });
    } catch (e) {
      this.startRoomPoll();
    }
    // 定时轮询兜底：真机上 watch 实时推送可能因切后台/连接问题丢失，
    // 每 4 秒主动查一次房间状态，确保一定能发现结算
    this.startRoomPoll();
  },

  goSettle() {
    if (this.settledNavigating) return;
    this.settledNavigating = true;
    clearActiveRoom();
    this.clearRoomPoll();
    wx.navigateTo({ url: '/pages/settle/settle?code=' + this.code });
  },

  startRoomPoll() {
    this.clearRoomPoll();
    this.roomPollTimer = setInterval(() => {
      if (!this.roomId || this.settledNavigating) {
        this.clearRoomPoll();
        return;
      }
      // 用 where({_id}) 而非 doc().get()，与进房时 where({code}) 走同一条已验证可读的路径，
      // 避免非创建者用 doc().get() 读不到别人创建的文档
      db.collection('rooms').where({ _id: this.roomId }).limit(1).get().then(res => {
        const r = res.data && res.data[0];
        if (r && r.status === 'ended') this.goSettle();
      }).catch(() => {});
    }, 3000);
  },

  clearRoomPoll() {
    if (this.roomPollTimer) {
      clearInterval(this.roomPollTimer);
      this.roomPollTimer = null;
    }
  },

  // 成员/记录的兜底轮询：watch 在真机切后台、断连、索引异常时可能不再推送，
  // 每 5 秒主动拉一次，保证两边看到的成员和记分记录一致
  startDataPoll() {
    this.clearDataPoll();
    this.dataPollTimer = setInterval(() => {
      if (!this.roomId || this.settledNavigating) return;
      this.fetchMembers();
      this.fetchRecords();
    }, 5000);
  },

  clearDataPoll() {
    if (this.dataPollTimer) {
      clearInterval(this.dataPollTimer);
      this.dataPollTimer = null;
    }
  },

  watchMembers() {
    try {
      this.memberWatcher = db.collection('members').where({ roomId: this.roomId }).watch({
        onChange: snapshot => {
          if (snapshot && snapshot.docs) {
            this.memberDocs = snapshot.docs;
            this.memberSig = null;
            this.applyData();
          }
        },
        onError: () => {}
      });
    } catch (e) {}
  },

  watchRecords() {
    try {
      this.recordWatcher = db.collection('records').where({ roomId: this.roomId }).watch({
        onChange: snapshot => {
          if (snapshot && snapshot.docs) {
            this.recordDocs = snapshot.docs;
            this.recordSig = null;
            this.applyData();
          }
        },
        onError: () => this.fetchRecords()
      });
    } catch (e) {
      this.fetchRecords();
    }
  },

  async fetchMembers() {
    try {
      const all = [];
      while (true) {
        const res = await db.collection('members')
          .where({ roomId: this.roomId })
          .skip(all.length)
          .limit(20)
          .get();
        all.push.apply(all, res.data);
        if (res.data.length < 20) break;
      }
      const sig = all.map(m => m._id + '|' + (m.nickname || '') + '|' + (m.avatarFileID || '')).join(',');
      if (sig === this.memberSig) return;
      this.memberSig = sig;
      this.memberDocs = all;
      this.applyData();
    } catch (e) {}
  },

  async fetchRecords() {
    try {
      const all = [];
      while (true) {
        const res = await db.collection('records')
          .where({ roomId: this.roomId })
          .skip(all.length)
          .limit(20)
          .get();
        all.push.apply(all, res.data);
        if (res.data.length < 20) break;
      }
      const sig = all.map(r => r._id + '|' + (r.delta || '')).join(',');
      if (sig === this.recordSig) return;
      this.recordSig = sig;
      this.recordDocs = all;
      this.applyData();
    } catch (e) {}
  },

  applyData() {
    const nets = {};
    const nameOf = {};
    this.memberDocs.forEach(m => {
      nameOf[m.openid] = m.nickname || '玩家';
    });
    // 兼容早期数据格式（只存了 openid/nickname，没有 from/to）
    const recDocs = this.recordDocs.map(r => {
      if (!r.toOpenid && r.openid) {
        return Object.assign({}, r, {
          toOpenid: r.openid,
          toName: r.nickname || '',
          fromOpenid: r._openid || '',
          fromName: ''
        });
      }
      return r;
    });
    recDocs.forEach(r => {
      if (r.toOpenid) {
        nets[r.toOpenid] = Math.round(((nets[r.toOpenid] || 0) + (r.delta || 0)) * 100) / 100;
      }
      if (r.fromOpenid) {
        nets[r.fromOpenid] = Math.round(((nets[r.fromOpenid] || 0) - (r.delta || 0)) * 100) / 100;
      }
    });
    const list = this.memberDocs.map(m => {
      const net = nets[m.openid] || 0;
      return {
        _id: m._id,
        openid: m.openid,
        nickname: m.nickname || '玩家',
        avatar: m.avatarFileID || '',
        net: net,
        netText: fmtSigned(net),
        isMe: m.openid === this.openid
      };
    });
    list.sort((a, b) => b.net - a.net);
    const me = list.find(x => x.isMe);
    this.meDoc = me || null;

    // 记分流水：谁 → 谁 +多少分，最新的排上面
    const recs = recDocs.slice().sort((a, b) => {
      const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      return tb - ta;
    }).map(r => {
      const d = r.createdAt ? new Date(r.createdAt) : null;
      const valid = d && !isNaN(d.getTime());
      const fromMe = r.fromOpenid === this.openid;
      const toMe = r.toOpenid === this.openid;
      return {
        _id: r._id,
        fromName: nameOf[r.fromOpenid] || r.fromName || '玩家',
        toName: nameOf[r.toOpenid] || r.toName || '玩家',
        fromMe: fromMe,
        toMe: toMe,
        deltaText: fmtSigned(r.delta),
        time: valid
          ? ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2)
          : ''
      };
    });

    this.setData({
      members: list,
      memberCount: list.length,
      myName: me ? me.nickname : '玩家',
      myAvatar: me ? me.avatar : '',
      myNetText: me ? me.netText : '0',
      records: recs,
      recordCount: recs.length
    });
  },

  onAvatarTap(e) {
    const openid = e.currentTarget.dataset.openid;
    if (this.data.room.status !== 'ongoing') {
      wx.showToast({ title: '房间已结束', icon: 'none' });
      return;
    }
    if (openid === this.openid) {
      this.setData({ showMe: true });
      return;
    }
    const target = this.data.members.find(x => x.openid === openid);
    if (!target) return;
    this.setData({
      payTarget: target,
      payAmount: ''
    });
  },

  onPayInput(e) {
    this.setData({ payAmount: e.detail.value });
  },

  closePay() {
    this.setData({ payTarget: null, payAmount: '' });
  },

  closeMe() {
    this.setData({ showMe: false });
  },

  noop() {},

  async confirmPay() {
    const target = this.data.payTarget;
    if (!target) return;
    const amount = Math.round((parseFloat(this.data.payAmount) || 0) * 100) / 100;
    if (!(amount > 0)) {
      wx.showToast({ title: '请输入大于 0 的分数', icon: 'none' });
      return;
    }
    wx.showLoading({ title: '记录中' });
    try {
      await db.collection('records').add({
        data: {
          roomId: this.roomId,
          fromOpenid: this.openid,
          fromName: this.data.myName,
          toOpenid: target.openid,
          toName: target.nickname,
          delta: amount,
          createdAt: db.serverDate()
        }
      });
      markStatsDirty();
      wx.hideLoading();
      this.closePay();
      wx.showToast({ title: '已给 ' + target.nickname + ' 加 ' + amount + ' 分', icon: 'none' });
    } catch (e) {
      wx.hideLoading();
      wx.showToast({ title: '记录失败', icon: 'none' });
    }
  },

  updateNickname() {
    wx.showModal({
      title: '更新昵称',
      editable: true,
      placeholderText: this.data.myName,
      success: res => {
        if (!res.confirm) return;
        const name = (res.content || '').trim();
        if (!name) {
          wx.showToast({ title: '昵称不能为空', icon: 'none' });
          return;
        }
        wx.showLoading({ title: '保存中' });
        const jobs = [];
        if (this.meDoc) {
          jobs.push(db.collection('members').doc(this.meDoc._id).update({ data: { nickname: name } }));
        }
        jobs.push(
          db.collection('users').where({ openid: this.openid }).limit(1).get().then(u => {
            if (u.data.length) {
              return db.collection('users').doc(u.data[0]._id).update({ data: { nickname: name } });
            }
            return null;
          })
        );
        Promise.all(jobs).then(() => {
          saveProfileCache({ nickname: name });
          markStatsDirty();
          wx.hideLoading();
          wx.showToast({ title: '已更新', icon: 'success' });
        }).catch(() => {
          wx.hideLoading();
          wx.showToast({ title: '更新失败', icon: 'none' });
        });
      }
    });
  },

  exitRoom() {
    if (this.data.isOwner) {
      wx.showToast({ title: '你是房主，请先结束房间再退出', icon: 'none' });
      return;
    }
    wx.showModal({
      title: '退出房间',
      content: '退出后你在本房的积分保留，确定退出吗？',
      success: res => {
        if (!res.confirm) return;
        if (this.meDoc) {
          db.collection('members').doc(this.meDoc._id).remove().then(() => {
            clearActiveRoom();
            wx.navigateBack();
          }).catch(() => {
            wx.showToast({ title: '退出失败', icon: 'none' });
          });
        } else {
          clearActiveRoom();
          wx.navigateBack();
        }
      }
    });
  },

  showQr() {
    this.setData({ showQr: true });
  },

  hideQr() {
    this.setData({ showQr: false });
  },

  onQrImgError() {
    // 若本地缓存路径失效，自动回退到云端 fileID
    if (this.data.qrLocalPath) {
      this.setData({ qrLocalPath: '' });
    }
  },

  endRoom() {
    wx.showModal({
      title: '结束房间',
      content: '结束后不能再记分，确定要结算吗？',
      success: res => {
        if (!res.confirm) return;
        wx.showLoading({ title: '处理中' });
        db.collection('rooms').doc(this.roomId).update({
          data: { status: 'ended', endedAt: db.serverDate() }
        }).then(() => {
          clearActiveRoom();
          markStatsDirty();
          wx.hideLoading();
          this.goSettle();
        }).catch(() => {
          wx.hideLoading();
          wx.showToast({ title: '操作失败', icon: 'none' });
        });
      }
    });
  },

  viewSettle() {
    wx.navigateTo({ url: '/pages/settle/settle?code=' + this.code });
  },

  onShareAppMessage() {
    return {
      title: '房号 ' + this.code + '，点进来一起记账',
      path: '/pages/index/index?room=' + this.code
    };
  }
});
