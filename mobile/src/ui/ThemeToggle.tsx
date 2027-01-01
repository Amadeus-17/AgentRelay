import { toggleTheme, useIsDark } from '../theme';
import { MoonIcon, SunIcon } from './icons';

export function ThemeToggle() {
  const dark = useIsDark();
  return <button type="button" className="dd-icon-btn dd-theme-toggle"
    aria-label={dark ? '切换到日间' : '切换到深色'} onClick={toggleTheme}>{dark ? <SunIcon /> : <MoonIcon />}</button>;
}
