import type { AppUpdate } from '../app-update';

export function AppUpdateBanner({ update, settings = false }: { update: AppUpdate; settings?: boolean }) {
  const { latest, available, checking, downloading, connected, percent } = update;
  if (!update.android || (!settings && (!available || update.dismissed))) return null;
  const disabled = checking || downloading || !connected;
  return <section className={settings ? 'dd-card dd-set-card dd-update' : 'dd-update dd-update-banner'}>
    {settings && <div className="dd-set-row">
      <div><strong>应用版本</strong><br /><small>{update.currentVersionName
        ? `v${update.currentVersionName} (#${update.currentVersionCode})` : '读取中…'}</small></div>
      <button type="button" disabled={disabled} onClick={update.checkNow}>{checking ? '检查中…' : '检查更新'}</button>
    </div>}
    {available && latest?.available && <div>
      <strong>发现新版本 v{latest.versionName}</strong>
      {latest.notes && <p>{latest.notes}</p>}
    </div>}
    {downloading && <div role="status">
      {percent === 100 ? '正在校验安装包' : '正在下载'} · {percent}%
      <progress value={percent} max={100} />
    </div>}
    {!downloading && <small role="status">{!connected ? '连接电脑后可检查更新' : update.error || update.statusText}</small>}
    {available && !downloading && <div className="dd-update-actions">
      {!settings && <button type="button" onClick={update.dismiss}>稍后</button>}
      <button type="button" disabled={disabled} onClick={update.installNow}>
        {update.permissionRequired ? '继续安装' : '立即更新'}
      </button>
    </div>}
  </section>;
}
