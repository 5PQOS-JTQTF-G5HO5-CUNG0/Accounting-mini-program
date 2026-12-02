const PROFILE_CACHE_KEY = 'user_profile_cache_v1';
const AVATAR_FILE_NAME = 'my_avatar.png';

function getAvatarLocalTarget() {
  return wx.env.USER_DATA_PATH + '/' + AVATAR_FILE_NAME;
}

function isValidCloudFileID(val) {
  return typeof val === 'string' && val.indexOf('cloud://') === 0;
}

function fileExists(filePath) {
  if (!filePath) return false;
  try {
    wx.getFileSystemManager().accessSync(filePath);
    return true;
  } catch (e) {
    return false;
  }
}

function readProfileCache() {
  try {
    const cache = wx.getStorageSync(PROFILE_CACHE_KEY);
    if (!cache || typeof cache !== 'object') return null;
    const avatarFileID = isValidCloudFileID(cache.avatarFileID) ? cache.avatarFileID : '';
    const avatarLocalPath =
      avatarFileID && cache.avatarLocalPath && fileExists(cache.avatarLocalPath)
        ? cache.avatarLocalPath
        : '';
    return {
      openid: cache.openid || '',
      userId: cache.userId || '',
      nickname: cache.nickname || '',
      avatarFileID: avatarFileID,
      avatarLocalPath: avatarLocalPath
    };
  } catch (e) {
    return null;
  }
}

function saveProfileCache(patch) {
  const prev = readProfileCache() || {
    openid: '',
    userId: '',
    nickname: '',
    avatarFileID: '',
    avatarLocalPath: ''
  };
  const next = Object.assign({}, prev, patch || {});
  if (!isValidCloudFileID(next.avatarFileID)) {
    next.avatarFileID = '';
    next.avatarLocalPath = '';
  }
  try {
    wx.setStorageSync(PROFILE_CACHE_KEY, next);
  } catch (e) {}
  return next;
}

function clearProfileCache() {
  try {
    wx.removeStorageSync(PROFILE_CACHE_KEY);
  } catch (e) {}
}

function saveTempToPersistent(tempFilePath) {
  if (!tempFilePath) return Promise.resolve('');
  const fs = wx.getFileSystemManager();
  const targetPath = getAvatarLocalTarget();
  return new Promise(resolve => {
    const doSave = () => {
      fs.saveFile({
        tempFilePath: tempFilePath,
        filePath: targetPath,
        success: saved => resolve(saved.savedFilePath || targetPath),
        fail: () => resolve(tempFilePath)
      });
    };
    try {
      if (fileExists(targetPath)) {
        fs.unlinkSync(targetPath);
      }
    } catch (e) {}
    doSave();
  });
}

function getTempHttpsUrl(fileID) {
  if (!isValidCloudFileID(fileID)) return Promise.resolve('');
  return new Promise(resolve => {
    wx.cloud.getTempFileURL({
      fileList: [fileID],
      success: res => {
        const item = res && res.fileList && res.fileList[0];
        resolve((item && item.tempFileURL) || '');
      },
      fail: () => resolve('')
    });
  });
}

function cacheAvatarToLocal(fileID, forceRefresh) {
  if (!isValidCloudFileID(fileID)) return Promise.resolve('');
  if (!forceRefresh) {
    const cache = readProfileCache();
    if (cache && cache.avatarFileID === fileID && cache.avatarLocalPath) {
      return Promise.resolve(cache.avatarLocalPath);
    }
  }
  return new Promise(resolve => {
    wx.cloud.downloadFile({
      fileID: fileID,
      success: res => {
        if (!res.tempFilePath) {
          getTempHttpsUrl(fileID).then(resolve);
          return;
        }
        saveTempToPersistent(res.tempFilePath).then(localPath => {
          if (localPath && localPath.indexOf(wx.env.USER_DATA_PATH) === 0) {
            saveProfileCache({ avatarFileID: fileID, avatarLocalPath: localPath });
          }
          resolve(localPath || '');
        });
      },
      fail: () => {
        getTempHttpsUrl(fileID).then(resolve);
      }
    });
  });
}

module.exports = {
  isValidCloudFileID,
  readProfileCache,
  saveProfileCache,
  clearProfileCache,
  saveTempToPersistent,
  cacheAvatarToLocal
};
