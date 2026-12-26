import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { gateway, type AppVersion, type UpdateInfo } from './gateway';

export function isNewerUpdate(current: number, info?: UpdateInfo | null): info is Extract<UpdateInfo, { available: true }> {
  return info?.available === true && Number.isSafeInteger(current) && current > 0 &&
    Number.isSafeInteger(info.versionCode) && info.versionCode > current &&
    typeof info.sha256 === 'string' && /^[a-f0-9]{64}$/.test(info.sha256);
}

const android = Capacitor.getPlatform() === 'android';
export type AppUpdate = ReturnType<typeof useAppUpdate>;

export function useAppUpdate(connected: boolean, origin?: string) {
  const [version, setVersion] = useState<AppVersion>();
  const [latest, setLatest] = useState<UpdateInfo>();
  const [checking, setChecking] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [percent, setPercent] = useState(0);
  const [statusText, setStatus] = useState('');
  const [error, setError] = useState('');
  const [dismissedCode, dismissCode] = useState<number>();
  const [permissionRequired, setPermission] = useState(false);
  const last = useRef(0);
  const generation = useRef(0);
  const busy = useRef(false);
  const installing = useRef(false);
  const currentVersionCode = version?.versionCode ?? 0;
  const available = isNewerUpdate(currentVersionCode, latest);

  useEffect(() => {
    if (!android) return;
    void gateway.getAppVersion().then(setVersion).catch(() => setError('无法读取应用版本。'));
    const progress = gateway.addListener('appUpdateProgress', event => setPercent(event.percent));
    return () => { void progress.then(handle => handle.remove()); };
  }, []);

  useEffect(() => {
    generation.current++;
    last.current = 0;
    busy.current = false;
    setChecking(false);
    setLatest(undefined);
    dismissCode(undefined);
    setStatus('');
    setError('');
    setPermission(false);
  }, [origin]);

  const check = useCallback(async (manual: boolean) => {
    if (!android || !connected || busy.current || installing.current) return;
    if (!manual && Date.now() - last.current < 300000) return;
    const id = generation.current;
    last.current = Date.now();
    busy.current = true;
    setChecking(true);
    try {
      const info = await gateway.checkAppUpdate();
      if (generation.current !== id) return;
      setVersion({ versionCode: info.currentVersionCode, versionName: info.currentVersionName });
      setLatest(info);
      if (manual) dismissCode(undefined);
      setError('');
      if (!permissionRequired || manual) {
        setPermission(false);
        setStatus(info.available && info.versionCode > info.currentVersionCode
          ? isNewerUpdate(info.currentVersionCode, info) ? '' : '更新信息无效。' : '当前已是最新版本');
      }
    } catch {
      if (manual && generation.current === id) setError('检查失败，请确认网关连接后重试。');
    } finally {
      if (generation.current === id) {
        busy.current = false;
        setChecking(false);
      }
    }
  }, [connected, origin, permissionRequired]);

  useEffect(() => {
    if (!android || !connected) return;
    void check(false);
    const listener = App.addListener('appStateChange', ({ isActive }) => { if (isActive) void check(false); });
    return () => { void listener.then(handle => handle.remove()); };
  }, [connected, check]);

  async function installNow() {
    if (!connected || installing.current || busy.current || !isNewerUpdate(currentVersionCode, latest)) return;
    const id = generation.current;
    installing.current = true;
    setDownloading(true);
    setPercent(0);
    setStatus('');
    setError('');
    try {
      const result = await gateway.installAppUpdate({ versionCode: latest.versionCode, sha256: latest.sha256 });
      if (id !== generation.current) return;
      setPermission(result.status === 'permission_required');
      setStatus(result.status === 'permission_required' ? result.message.replace('立即更新', '继续安装') : '请在系统安装界面确认安装。');
    } catch (e) {
      if (id === generation.current) setError(e instanceof Error ? e.message : '更新失败，请重试。');
    } finally {
      installing.current = false;
      setDownloading(false);
    }
  }

  return { android, connected, currentVersionName: version?.versionName, currentVersionCode, latest, available,
    checking, downloading, percent, statusText, error, permissionRequired, checkNow: () => check(true), installNow,
    dismissed: latest?.available && latest.versionCode === dismissedCode,
    dismiss: () => { if (latest?.available) dismissCode(latest.versionCode); } };
}
