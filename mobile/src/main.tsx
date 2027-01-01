import './ui/theme.css';
import { createRoot } from 'react-dom/client';
import { ErrorBoundary } from './ui/ErrorBoundary';
import { RealApp } from './ui/RealApp';

try {
  localStorage.removeItem('deskduo-test-ui');
} catch { /* Rendering also works when browser storage is unavailable. */ }

const root = document.getElementById('root');
if (root) createRoot(root).render(<ErrorBoundary><RealApp /></ErrorBoundary>);
