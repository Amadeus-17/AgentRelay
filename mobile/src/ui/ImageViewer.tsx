import { useDarkChrome } from '../theme';
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { CloseIcon, DownloadIcon, FileIcon, RefreshIcon } from './icons';
import { PreviewComposer, useHasPreviewComposer } from './PreviewComposer';

type Point = { x: number; y: number };
type View = Point & { scale: number };
type Layout = { width: number; height: number; imageWidth: number; imageHeight: number };
type Drag = { kind: 'drag'; start: Point; view: View; time: number; single: boolean };
type Gesture = Drag | { kind: 'pinch'; center: Point; distance: number; view: View };
const minScale = 1;
const maxScale = 5;
const doubleTapScale = 2.5;
const initialView = { scale: minScale, x: 0, y: 0 };
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

function constrain(view: View, layout: Layout): View {
  const x = layout.width - layout.imageWidth * view.scale;
  const y = layout.height - layout.imageHeight * view.scale;
  return { scale: view.scale, x: x > 0 ? x / 2 : clamp(view.x, x, 0), y: y > 0 ? y / 2 : clamp(view.y, y, 0) };
}

function zoomFrom(view: View, oldCenter: Point, newCenter: Point, nextScale: number): View {
  const scale = clamp(nextScale, minScale, maxScale);
  const ratio = scale / view.scale;
  return { scale, x: newCenter.x - (oldCenter.x - view.x) * ratio, y: newCenter.y - (oldCenter.y - view.y) * ratio };
}

export function useMediaDialog(onClose: () => void) {
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    const back = (event: Event) => {
      const details = (event as CustomEvent<{ handled: boolean }>).detail;
      if (!element.open || !details || details.handled) return;
      details.handled = true;
      event.stopImmediatePropagation();
      close.current();
    };
    window.addEventListener('dd-back', back, true);
    return () => {
      window.removeEventListener('dd-back', back, true);
      if (element.open) element.close();
    };
  }, []);
  return dialog;
}

function useImageGestures(onClose: () => void, src: string | undefined, fitWidth: boolean) {
  const stage = useRef<HTMLDivElement>(null);
  const [natural, setNatural] = useState<{ width: number; height: number }>();
  const [layout, setLayout] = useState<Layout>();
  const [view, setView] = useState(initialView);
  const [pull, setPull] = useState(0);
  const liveView = useRef(view);
  const points = useRef(new Map<number, Point>());
  const gesture = useRef<Gesture | undefined>(undefined);
  const lastTap = useRef<{ at: Point; time: number } | undefined>(undefined);
  const long = fitWidth || (natural && natural.height > natural.width * 2);

  useLayoutEffect(() => {
    points.current.clear();
    gesture.current = lastTap.current = undefined;
    liveView.current = initialView;
    setNatural(undefined);
    setLayout(undefined);
    setView(initialView);
    setPull(0);
  }, [src]);

  function move(next: View, bounds: Layout) {
    liveView.current = constrain(next, bounds);
    setView(liveView.current);
  }

  useLayoutEffect(() => {
    const pane = stage.current;
    if (!pane || !natural) return;
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = pane;
      if (!width || !height) return;
      const fit = long ? width / natural.width : Math.min(width / natural.width, height / natural.height, 1);
      const next = { width, height, imageWidth: natural.width * fit, imageHeight: natural.height * fit };
      setLayout(next);
      move(initialView, next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [natural, long]);

  function point(event: PointerEvent<HTMLDivElement>): Point {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function down(event: PointerEvent<HTMLDivElement>) {
    if (!layout || event.button !== 0 || points.current.size === 2) return;
    const at = point(event);
    points.current.set(event.pointerId, at);
    event.currentTarget.setPointerCapture(event.pointerId);
    const [first, second] = points.current.values();
    if (second) {
      lastTap.current = undefined;
      setPull(0);
      gesture.current = { kind: 'pinch', center: midpoint(first, second), distance: Math.max(distance(first, second), 1), view: liveView.current };
    } else {
      gesture.current = { kind: 'drag', start: at, view: liveView.current, time: performance.now(), single: true };
    }
  }

  function pullDistance(at: Point, drag: Drag) {
    const dx = at.x - drag.start.x;
    const dy = at.y - drag.start.y;
    // A tall image scrolls normally; only a new pull from its top can dismiss it.
    return drag.single && drag.view.scale === minScale && (!long || drag.view.y >= -1) &&
      dy > 0 && dy > Math.abs(dx) * 1.25 ? dy : 0;
  }

  function dragImage(event: PointerEvent<HTMLDivElement>) {
    const active = gesture.current;
    if (!layout || !active || !points.current.has(event.pointerId)) return;
    const at = point(event);
    points.current.set(event.pointerId, at);
    if (active.kind === 'pinch') {
      const [first, second] = points.current.values();
      if (!second) return;
      const scale = active.view.scale * distance(first, second) / active.distance;
      move(zoomFrom(active.view, active.center, midpoint(first, second), scale), layout);
    } else {
      const dismiss = pullDistance(at, active);
      setPull(dismiss * .55);
      move({ ...active.view, x: active.view.x + at.x - active.start.x, y: active.view.y + at.y - active.start.y }, layout);
    }
  }

  function toggleZoom(at: Point) {
    if (!layout) return;
    const before = liveView.current;
    move(zoomFrom(before, at, at, before.scale > minScale + .01 ? minScale : doubleTapScale), layout);
  }

  function end(event: PointerEvent<HTMLDivElement>, cancelled: boolean) {
    if (!points.current.delete(event.pointerId)) return;
    const active = gesture.current;
    setPull(0);
    const [remaining] = points.current.values();
    gesture.current = remaining ? { kind: 'drag', start: remaining, view: liveView.current, time: 0, single: false } : undefined;
    if (cancelled || active?.kind !== 'drag' || !active.single) return;
    const at = point(event);
    if (pullDistance(at, active) > 90) { onClose(); return; }
    const time = performance.now();
    if (time - active.time > 330 || distance(at, active.start) > 12) {
      lastTap.current = undefined;
      return;
    }
    const previous = lastTap.current;
    if (previous && time - previous.time < 360 && distance(previous.at, at) < 36) {
      lastTap.current = undefined;
      toggleZoom(at);
    } else lastTap.current = { at, time };
  }

  return { stage, layout, view, pull, long, setNatural, down, dragImage, end, toggleZoom,
    scrollBy(dy: number) { if (layout) move({ ...liveView.current, y: liveView.current.y + dy }, layout); } };
}

export function useVisualViewportSize(dialog: RefObject<HTMLDialogElement | null>) {
  useLayoutEffect(() => {
    const area = window.visualViewport;
    const element = dialog.current;
    if (!area || !element) return;
    const size = () => {
      element.style.setProperty('--dd-photo-width', `${area.width}px`);
      element.style.setProperty('--dd-photo-height', `${area.height}px`);
    };
    size();
    area.addEventListener('resize', size);
    return () => area.removeEventListener('resize', size);
  }, [dialog]);
}

export function ImageViewer({ src, title, onClose, fallback, footer, onDownload, downloading, downloadNotice, downloadError }: {
  src?: string; title: string; onClose: () => void; fallback?: ReactNode; footer?: ReactNode;
  onDownload?: () => void; downloading?: boolean; downloadNotice?: string; downloadError?: string;
}) {
  useDarkChrome();
  const dialog = useMediaDialog(onClose);
  const g = useImageGestures(onClose, src, !!footer);
  const hasComposer = useHasPreviewComposer();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useLayoutEffect(() => { setFailed(false); }, [src]);
  const zoom = Math.round(g.view.scale * 100);
  const center = { x: (g.layout?.width ?? 0) / 2, y: (g.layout?.height ?? 0) / 2 };
  useVisualViewportSize(dialog);
  const showFooter = Boolean(footer || hasComposer);
  return createPortal(<dialog ref={dialog} className="dd-image-viewer" data-theme="dark" data-footer={showFooter || undefined} aria-label="图片预览"
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <header>
      <strong>{title || '图片'}</strong>
      {g.layout && !failed && <button type="button" className="dd-image-viewer-zoom" onClick={() => g.toggleZoom(center)}
        aria-label={zoom > 100 ? '恢复图片大小' : '放大图片'}>{zoom}%</button>}
      {onDownload ? (
        <button type="button" aria-label={downloading ? '正在下载原文件' : '下载原文件到手机'} title="下载原文件到手机"
          disabled={downloading} onClick={onDownload}><DownloadIcon size={19} /></button>
      ) : src && <a href={src} download aria-label="下载图片"><DownloadIcon size={19} /></a>}
      <button type="button" aria-label="关闭图片预览" onClick={onClose} autoFocus><CloseIcon size={22} /></button>
    </header>
    <div ref={g.stage} className="dd-image-viewer-stage" data-zoom={zoom} data-long={g.long || undefined}
      onPointerDown={g.down} onPointerMove={g.dragImage}
      onPointerUp={event => g.end(event, false)} onPointerCancel={event => g.end(event, true)}
      onLostPointerCapture={event => g.end(event, true)} onWheel={event => g.scrollBy(-event.deltaY)}>
      {(downloading || downloadNotice || downloadError) && (
        <div className="dd-download-banner" data-tone={downloadError ? 'error' : downloadNotice ? 'ok' : undefined} role="status">
          {downloadError || downloadNotice || '正在从电脑下载原文件…'}
        </div>
      )}
      {src && !failed ? <img key={attempt} src={src} alt={title} draggable={false}
        onLoad={event => g.setNatural({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
        onError={() => setFailed(true)}
        style={g.layout ? { width: g.layout.imageWidth, height: g.layout.imageHeight,
          transform: `translate3d(${g.view.x}px, ${g.view.y + g.pull}px, 0) scale(${g.view.scale})` } : { visibility: 'hidden' }} />
        : <div className="dd-image-viewer-fallback">{failed ? <button type="button" onClick={() => {
          setFailed(false); setAttempt(value => value + 1);
        }}>图片暂不可用，重试</button> : fallback}</div>}
    </div>
    {showFooter && <div className="dd-preview-bottom">
      {footer}
      <PreviewComposer />
    </div>}
  </dialog>, document.body);
}

export function ImageThumbnail({ src, alt, onDownload, downloading, downloadNotice, downloadError }: {
  src: string; alt: string;
  onDownload?: () => void; downloading?: boolean; downloadNotice?: string; downloadError?: string;
}) {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [long, setLong] = useState(false);
  return <>
    <button type="button" className="image-thumbnail" aria-label={failed ? '图片不可用，点击重试' : alt ? `查看图片：${alt}` : '查看图片'}
      onClick={() => {
        if (failed) { setFailed(false); setAttempt(value => value + 1); } else setOpen(true);
      }}>
      {failed ? <span className="image-unavailable"><FileIcon size={20} /><RefreshIcon size={12} /></span>
        : <img key={attempt} src={src} alt={alt} loading="lazy" decoding="async"
          onError={() => setFailed(true)}
          onLoad={event => setLong(event.currentTarget.naturalHeight > event.currentTarget.naturalWidth * 2)} />}
      {long && !failed && <span className="image-thumbnail-label" aria-hidden="true">长图</span>}
    </button>
    {open && <ImageViewer src={src} title={alt} onClose={() => setOpen(false)}
      onDownload={onDownload} downloading={downloading} downloadNotice={downloadNotice} downloadError={downloadError} />}
  </>;
}
