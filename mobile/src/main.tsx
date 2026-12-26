import { createRoot } from 'react-dom/client';
import { RealApp } from './ui/RealApp';

try {
  localStorage.removeItem('deskduo-test-ui');
} catch { /* Rendering also works when browser storage is unavailable. */ }

const root = document.getElementById('root');
if (root) createRoot(root).render(<RealApp />);
