import { Link, useLocation } from 'react-router';
import { Home, Bitcoin, Bell, Send, ArrowDownToLine } from 'lucide-react';
import { useAuth } from '@/contexts/AuthContext';
import { cn } from '@/lib/utils';

const MobileBottomNav = () => {
  const location = useLocation();
  const { user } = useAuth();

  if (!user) return null;

  // The Bitcoin wallet is the main product, so it holds the centre
  // slot with an orange chip. Send and Receive are always visible
  // (CEO standing rule) and point at the Bitcoin wallet's own
  // send/receive dialogs via ?action= — the old Send pointed at
  // /transfer (Zambia-only ZMW) and Receive was absent entirely
  // (world-release fix 2026-12-20). QR Pay stays reachable from the
  // dashboard/header drawer.
  const navItems = [
    { icon: Home, label: 'Home', path: '/dashboard', featured: false },
    { icon: ArrowDownToLine, label: 'Receive', path: '/bitcoin-wallet?action=receive', featured: false },
    { icon: Bitcoin, label: 'Bitcoin', path: '/bitcoin-wallet', featured: true },
    { icon: Send, label: 'Send', path: '/bitcoin-wallet?action=send', featured: false },
    { icon: Bell, label: 'Alerts', path: '/notifications', featured: false },
  ];

  return (
    <nav className="fixed bottom-0 left-0 right-0 z-50 bg-card border-t border-border md:hidden safe-area-inset-bottom">
      <div className="flex items-center justify-around h-16">
        {navItems.map((item) => {
          const isActive = location.pathname === item.path.split('?')[0] && !item.path.includes('?action=');
          return (
            <Link
              key={item.path}
              to={item.path}
              className={cn(
                'flex flex-col items-center justify-center flex-1 h-full py-2 transition-colors',
                isActive
                  ? 'text-primary'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {item.featured ? (
                <span className="flex h-8 w-8 items-center justify-center rounded-full bg-bitcoin text-bitcoin-foreground">
                  <item.icon className="h-5 w-5" />
                </span>
              ) : (
                <item.icon className={cn('h-5 w-5', isActive && 'text-primary')} />
              )}
              <span className={cn('text-xs mt-1', (isActive || item.featured) && 'font-semibold', item.featured && 'text-foreground')}>
                {item.label}
              </span>
            </Link>
          );
        })}
      </div>
    </nav>
  );
};

export default MobileBottomNav;
