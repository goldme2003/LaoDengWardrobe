import Taro from '@tarojs/taro';

type PhotoSource = 'camera' | 'album';

/**
 * v2.6.9：带隐私授权与明确失败反馈的选图工具——修复真机「点添加照片无反应」。
 *
 * 根因：chooseImage 属隐私接口，基础库 3.x 起真机强制校验《用户隐私保护指引》；
 * 新 AppID（wx39b06c23f0c0b71e）若未在 mp.weixin.qq.com 配置该指引（或未声明
 * 「相册」「摄像头」权限），真机调用直接 fail，而日记页/试穿编辑页此前 catch 后
 * 仅 console 静默，表现为添加照片、记录日记、添加试穿全部「点了没反应」。
 *
 * 处理顺序：隐私授权（getPrivacySetting → requirePrivacyAuthorize）→ chooseImage →
 * 失败时按错误类型给出可理解的提示（取消操作静默返回 null，不打扰）。
 */
export const pickPhotos = async (opts: {
  count: number;
  source: PhotoSource;
}): Promise<string[] | null> => {
  // 基础库支持时先走隐私授权弹窗（首次触发平台隐私弹窗；已同意过则跳过）
  const getPrivacySetting = (Taro as unknown as {
    getPrivacySetting?: (o: Record<string, unknown>) => Promise<{ needAuthorization?: boolean }>;
  }).getPrivacySetting;
  const requirePrivacyAuthorize = (Taro as unknown as {
    requirePrivacyAuthorize?: (o: Record<string, unknown>) => Promise<unknown>;
  }).requirePrivacyAuthorize;
  if (getPrivacySetting && requirePrivacyAuthorize) {
    try {
      const setting = await getPrivacySetting.call(Taro, {});
      if (setting && setting.needAuthorization) {
        await requirePrivacyAuthorize.call(Taro, {});
      }
    } catch (e) {
      // 用户在隐私弹窗拒绝：给出明确指引后返回
      console.warn('[PhotoPicker] 隐私授权未通过', e);
      Taro.showModal({
        title: '需要隐私授权',
        content:
          '使用拍照/相册需同意《用户隐私保护指引》。可在「…」→ 设置 → 隐私与权限中重新授权；若提示协议未配置，请联系开发者在小程序后台完成配置。',
        showCancel: false,
        confirmText: '知道了'
      });
      return null;
    }
  }

  try {
    const res = await Taro.chooseImage({
      count: Math.max(1, opts.count),
      sizeType: ['compressed'],
      sourceType: [opts.source === 'camera' ? 'camera' : 'album']
    });
    const paths = res.tempFilePaths || [];
    return paths.length > 0 ? paths : null;
  } catch (e) {
    const errMsg = String((e as { errMsg?: string })?.errMsg || e || '');
    if (/cancel/i.test(errMsg)) return null; // 用户主动取消，不打扰
    console.warn('[PhotoPicker] chooseImage 失败', errMsg);
    if (/privacy/i.test(errMsg)) {
      // 隐私协议未配置（平台侧缺少《用户隐私保护指引》）或未同意
      Taro.showModal({
        title: '暂时无法使用相册/相机',
        content:
          '小程序《用户隐私保护指引》尚未在微信公众平台配置（需声明「相册」「摄像头」权限），真机上拍照/选图会被系统拦截。请联系开发者完成后台配置后重试。',
        showCancel: false,
        confirmText: '知道了'
      });
    } else if (/auth|deny|denied/i.test(errMsg)) {
      Taro.showModal({
        title: '未获得相册/相机权限',
        content: '可在「…」→ 设置 → 隐私与权限中开启相机/相册权限后重试。',
        confirmText: '去设置',
        cancelText: '取消',
        success: (r) => {
          if (r.confirm) Taro.openSetting().catch(() => undefined);
        }
      });
    } else {
      Taro.showToast({ title: '添加照片未成功，请重试', icon: 'none' });
    }
    return null;
  }
};
