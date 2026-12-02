const app = getApp();
const { readProfileCache, cacheAvatarToLocal } = require('../../utils/profileCache');
const {
  getCachedStats,
  isStatsDirty,
  shouldRefreshStats,
  loadStats
} = require('../../utils/statsService');

Page({
  data: {
    loading: true,
    nickname: '微信用户',
    avatarUrl: '',
    avatarChar: '我',
    totalNet: 0,
    totalNetText: '0',
    winCount: 0,
    loseCount: 0,
    winRateText: '0%',
    yearGroups: [],
    hasData: false
  },

  onLoad() {
    this.avatarFileID = '';
    this.avatarRetried = false;
    const cached = getCachedStats(app.globalData.openid || '');
    if (cached) {
      this.applyStats(cached);
    }
  },

  onShow() {
    const cached = getCachedStats(app.globalData.openid || '');
    if (cached) {
      this.applyStats(cached);
    }
    if (!cached || shouldRefreshStats(20000)) {
      this.load(isStatsDirty());
    }
  },

  onPullDownRefresh() {
    this.load(true).finally(() => {
      wx.stopPullDownRefresh();
    });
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

  applyStats(stats) {
    if (!stats) return;
    const profileCache = readProfileCache();
    const cloudAvatar = stats.avatarFileID || (profileCache && profileCache.avatarFileID) || '';
    const nickname =
      (stats.nickname && stats.nickname !== '微信用户' ? stats.nickname : '') ||
      (profileCache && profileCache.nickname) ||
      '微信用户';
    const localAvatar =
      cloudAvatar && profileCache && profileCache.avatarFileID === cloudAvatar && profileCache.avatarLocalPath
        ? profileCache.avatarLocalPath
        : '';

    this.avatarFileID = cloudAvatar;
    this.avatarRetried = false;

    this.setData({
      loading: false,
      nickname: nickname,
      avatarUrl: localAvatar,
      avatarChar: nickname.slice(0, 1),
      totalNet: stats.totalNet,
      totalNetText: stats.totalNetText,
      winCount: stats.winCount,
      loseCount: stats.loseCount,
      winRateText: stats.winRateText,
      yearGroups: stats.yearGroups,
      hasData: stats.hasData
    });

    if (cloudAvatar && !localAvatar) {
      cacheAvatarToLocal(cloudAvatar).then(p => {
        if (p && this.avatarFileID === cloudAvatar) {
          this.setData({ avatarUrl: p });
        }
      });
    }
  },

  async load(force) {
    try {
      let myOpenid = app.globalData.openid || '';
      if (!myOpenid) {
        try {
          myOpenid = await app.getOpenId();
        } catch (e) {}
      }
      const stats = await loadStats(myOpenid, { force: !!force });
      this.applyStats(stats);
    } catch (e) {
      if (this.data.loading) {
        this.setData({ loading: false });
      }
      if (force || !this.data.hasData) {
        wx.showToast({ title: '战绩加载失败', icon: 'none' });
      }
    }
  },

  openRoomDetail(e) {
    const code = e.currentTarget.dataset.code;
    const canOpen = e.currentTarget.dataset.canOpen;
    if (!canOpen || !code) return;
    wx.navigateTo({ url: '/pages/settle/settle?code=' + code });
  }
});
