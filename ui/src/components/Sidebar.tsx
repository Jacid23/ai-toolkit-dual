'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  Home,
  Settings,
  BrainCircuit,
  Images,
  Plus,
  X,
  Sparkles,
  Power,
  RotateCcw,
  Columns3,
  Library,
  FolderTree,
  ListOrdered,
} from 'lucide-react';
import { FaXTwitter, FaDiscord, FaYoutube } from 'react-icons/fa6';
import { createGlobalState } from 'react-global-hooks';
import ThemeToggle from './ThemeToggle';
import ThemeLogo from './ThemeLogo';
import ActiveJobWidget from './ActiveJobWidget';
import OstrisCloudBalance from './OstrisCloudBalance';
import { useToolkitShutdown } from './useToolkitShutdown';
import { apiClient } from '@/utils/api';

export const mobileSidebarState = createGlobalState<boolean>(false);

// DUAL BUILD: how many training samples are still to come (Sample Queue page)
const useSampleQueueCount = () => {
  const [count, setCount] = useState(0);
  useEffect(() => {
    let alive = true;
    const load = () =>
      apiClient
        .get('/api/sample_queue?count=1')
        .then(r => alive && setCount(Number(r.data?.count) || 0))
        .catch(() => {});
    load();
    const t = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);
  return count;
};

const Sidebar = () => {
  const [isMobileOpen, setIsMobileOpen] = mobileSidebarState.use();
  const pathname = usePathname();
  const shutdown = useToolkitShutdown();
  const sampleCount = useSampleQueueCount();

  // Close mobile menu on route change
  useEffect(() => {
    setIsMobileOpen(false);
  }, [pathname]);

  // Lock body scroll when mobile menu open
  useEffect(() => {
    if (isMobileOpen) {
      document.body.style.overflow = 'hidden';
    } else {
      document.body.style.overflow = '';
    }
    return () => {
      document.body.style.overflow = '';
    };
  }, [isMobileOpen]);

  const navigation = [
    { name: 'Dashboard', href: '/dashboard', icon: Home },
    { name: 'Generate', href: '/generate', icon: Sparkles, badge: 'alpha' },
    { name: 'New Job', href: '/jobs/new', icon: Plus },
    { name: 'Unfinished', href: '/jobs', icon: BrainCircuit },
    { name: 'Completed', href: '/trainings', icon: FolderTree },
    { name: 'Sample Queue', href: '/sample-queue', icon: ListOrdered, count: sampleCount },
    { name: 'Compare', href: '/compare', icon: Columns3 },
    { name: 'Datasets', href: '/datasets', icon: Images },
    { name: 'Prompts', href: '/prompts', icon: Library },
    { name: 'Settings', href: '/settings', icon: Settings },
  ];

  const socialsBoxClass =
    'flex flex-col items-center justify-center p-1 hover:bg-gray-800 rounded-lg transition-colors';
  const socialIconClass = 'w-5 h-5 text-gray-400 hover:text-white';

  const sidebarContent = (
    <>
      <div className="px-4 py-3 flex items-center justify-between">
        <h1 className="text-l">
          <ThemeLogo />
          <span className="font-bold uppercase">Ostris</span>
          <span className="ml-2 uppercase text-gray-300">AI-Toolkit</span>
        </h1>
        <button
          onClick={() => setIsMobileOpen(false)}
          className="md:hidden text-gray-400 hover:text-white p-1"
          aria-label="Close menu"
        >
          <X className="w-5 h-5" />
        </button>
      </div>
      <OstrisCloudBalance />
      <nav className="flex-1">
        <ul className="px-2 py-4 space-y-2">
          {navigation.map(item => (
            <li key={item.name}>
              <Link
                href={item.href}
                className="flex items-center px-4 py-2 text-gray-300 hover:bg-gray-800 rounded-lg transition-colors"
              >
                <item.icon className="w-5 h-5 mr-3" />
                {item.name}
                {'count' in item && !!item.count && (
                  <span className="ml-auto min-w-[1.25rem] rounded-full bg-blue-600 px-1.5 py-0.5 text-center text-[10px] leading-none text-white">
                    {item.count}
                  </span>
                )}
                {'badge' in item && item.badge && (
                  <span className="ml-2 px-1.5 py-0.5 text-[10px] leading-none uppercase tracking-wide rounded bg-blue-600/20 text-blue-400 border border-blue-500/40">
                    {item.badge}
                  </span>
                )}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      <ActiveJobWidget />
      <a
        href="https://ostris.com/support"
        target="_blank"
        rel="noreferrer"
        className="group flex items-center space-x-2 px-4 py-3 text-gray-400 hover:text-gray-200 transition-colors"
      >
        <svg
          height="20"
          width="20"
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 24 24"
          style={{ overflow: 'visible' }}
        >
          <path
            className="animate-heartbeat"
            d="m7 3c-1.5355 0-3.0784 0.5-4.25 1.7-2.3431 2.4-2.2788 6.1 0 8.5l9.25 9.8 9.25-9.8c2.279-2.4 2.343-6.1 0-8.5-2.343-2.3-6.157-2.3-8.5 0l-0.75 0.8-0.75-0.8c-1.172-1.2-2.7145-1.7-4.25-1.7z"
            fill="#c0392b"
          />
        </svg>
        <span className="uppercase text-sm font-medium tracking-wide">Support AI-Toolkit</span>
      </a>

      {/* Dual-build server controls (launcher console is hidden, so control it here) */}
      <div className="px-2 py-2 border-t border-gray-800 grid grid-cols-2 gap-2">
        <button
          disabled={shutdown.pending}
          onClick={() => {
            if (
              confirm(
                'Restart the AI-Toolkit server? It bounces and comes back in a few seconds. Training jobs keep running.',
              )
            ) {
              fetch('/api/system/restart').catch(() => {});
            }
          }}
          className="flex items-center justify-center gap-2 px-3 py-2 text-sm text-gray-300 bg-gray-800 hover:bg-gray-700 rounded-lg transition-colors"
          title="Rebuild and restart the server"
        >
          <RotateCcw className="w-4 h-4" /> Restart
        </button>
        <button
          disabled={shutdown.pending}
          onClick={() => void shutdown.request()}
          className="flex items-center justify-center gap-2 px-3 py-2 text-sm text-red-300 bg-gray-800 hover:bg-red-900/40 rounded-lg transition-colors disabled:opacity-60"
          title="Stop active jobs and shut down AI Toolkit"
        >
          <Power className="w-4 h-4" /> Shutdown
        </button>
        {shutdown.message && <p className="col-span-2 px-1 text-xs text-gray-200" role={shutdown.failed ? 'alert' : 'status'}>{shutdown.message}</p>}
      </div>

      {/* Social links grid */}
      <div className="px-2 py-1.5 border-t border-gray-800">
        <div className="grid grid-cols-4 gap-2">
          <a href="https://discord.gg/VXmU2f5WEU" target="_blank" rel="noreferrer" className={socialsBoxClass}>
            <FaDiscord className={socialIconClass} />
          </a>
          <a href="https://www.youtube.com/@ostrisai" target="_blank" rel="noreferrer" className={socialsBoxClass}>
            <FaYoutube className={socialIconClass} />
          </a>
          <a href="https://x.com/ostrisai" target="_blank" rel="noreferrer" className={socialsBoxClass}>
            <FaXTwitter className={socialIconClass} />
          </a>
          <ThemeToggle />
        </div>
      </div>
      <div className="text-center text-[10px] text-gray-400 py-1 bg-gray-800">
        Ostris AI-Toolkit v{process.env.NEXT_PUBLIC_APP_VERSION}
      </div>
    </>
  );

  return (
    <>
      {/* Desktop sidebar - always visible on md+ */}
      <div className="hidden md:flex flex-col w-59 shrink-0 overflow-y-auto overflow-x-hidden bg-gray-900 text-gray-100">
        {sidebarContent}
      </div>

      {/* Mobile overlay sidebar */}
      <div
        className={`md:hidden fixed inset-0 bg-black/60 z-40 transition-opacity duration-300 ease-in-out ${
          isMobileOpen ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
        }`}
        onClick={() => setIsMobileOpen(false)}
        aria-hidden="true"
      />
      <div
        className={`md:hidden fixed top-0 left-0 bottom-0 w-64 max-w-[85vw] bg-gray-900 text-gray-100 z-50 flex flex-col shadow-xl transform transition-transform duration-300 ease-in-out ${
          isMobileOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        {sidebarContent}
      </div>
    </>
  );
};

export default Sidebar;
