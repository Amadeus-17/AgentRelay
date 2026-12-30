import './ui/tokens.css';
import './ui/ui.css';
import { installIosViewportGuard } from './ios-keyboard';
import { initTheme } from './ui/theme';
import { createRoot } from 'react-dom/client';
import { ErrorBoundary } from './ui/ErrorBoundary';
import { RealApp } from './ui/RealApp';

initTheme();
installIosViewportGuard();

try {
  localStorage.removeItem('deskduo-test-ui');
} catch { /* Rendering also works when browser storage is unavailable. */ }

const root = document.getElementById('root');
if (root) createRoot(root).render(<ErrorBoundary><RealApp /></ErrorBoundary>);
