const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

// 环境共享鉴权函数：被共享方（点单小程序 wx6692ec16fb8c184d）cloud.init 时会自动调用
exports.main = async (event, context) => {
  const wxContext = cloud.getWXContext()
  console.log('[cloudbase_auth] FROM_APPID:', wxContext.FROM_APPID)
  console.log('[cloudbase_auth] FROM_OPENID:', wxContext.FROM_OPENID)

  // 只允许点单小程序访问，其他来源拒绝
  if (wxContext.FROM_APPID !== 'wx6692ec16fb8c184d') {
    return { errCode: 403, errMsg: 'forbidden: unknown appid' }
  }

  return {
    errCode: 0,
    errMsg: '',
    auth: JSON.stringify({ from: 'diandan' }),
  }
}
