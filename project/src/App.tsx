import { useLayoutEffect, useRef, lazy, Suspense, type ReactNode } from 'react';
import { useLocation, useNavigationType, Routes, Route, Navigate } from 'react-router-dom';
import { CartProvider } from '@/context/CartContext';
import { CustomerAuthProvider } from '@/context/CustomerAuthContext';
import { ToastProvider } from '@/components/Toast';
import { AdminAuthProvider, useAdminAuth } from '@/context/AdminAuthContext';
import { useAuth } from '@/context/CustomerAuthContext';
import Navbar from '@/components/Navbar';
import Footer from '@/components/Footer';
import BottomNavigation from '@/components/BottomNavigation';

// Core marketplace pages loaded eagerly for immediate first paint
import HomePage from '@/pages/HomePage';
import BrandsPage from '@/pages/BrandsPage';
import BrandProductPage from '@/pages/BrandProductPage';
import CartPage from '@/pages/CartPage';

// Lazy-loaded customer & auxiliary pages
const CheckoutPage = lazy(() => import('@/pages/CheckoutPage'));
const WalletPage = lazy(() => import('@/pages/WalletPage'));
const OrdersPage = lazy(() => import('@/pages/OrdersPage'));
const ProfilePage = lazy(() => import('@/pages/ProfilePage'));
const CorporatePage = lazy(() => import('@/pages/CorporatePage'));
const CareersPage = lazy(() => import('@/pages/CareersPage'));
const ContactUs = lazy(() => import('@/pages/ContactUs'));
const TermsOfUse = lazy(() => import('@/pages/TermsOfUse'));
const PrivacyPolicy = lazy(() => import('@/pages/PrivacyPolicy'));
const FaqPage = lazy(() => import('@/pages/FaqPage'));
const OfferTerms = lazy(() => import('@/pages/OfferTerms'));
const RefundAndCancellation = lazy(() => import('@/pages/RefundAndCancellation'));
const AboutPage = lazy(() => import('@/pages/AboutPage'));
const HowItWorksPage = lazy(() => import('@/pages/HowItWorksPage'));
const NotFoundPage = lazy(() => import('@/pages/NotFoundPage'));

// Lazy-loaded Admin pages (heavy ledgers, dashboards, reconciliations)
const AdminLoginPage = lazy(() => import('@/pages/AdminLoginPage'));
const AdminResetPasswordPage = lazy(() => import('@/pages/AdminResetPasswordPage'));
const AdminDashboardPage = lazy(() => import('@/pages/AdminDashboardPage'));
const AdminUpiDirectPage = lazy(() => import('@/pages/AdminUpiDirectPage'));
const AdminCustomerLedgerPage = lazy(() => import('@/pages/AdminCustomerLedgerPage'));
const AdminB2bCustomersPage = lazy(() => import('@/pages/AdminB2bCustomersPage'));
const AdminB2bLedgerPage = lazy(() => import('@/pages/AdminB2bLedgerPage'));
const AdminCompanyLedgerPage = lazy(() => import('@/pages/AdminCompanyLedgerPage'));
const AdminGiftCardSalesPage = lazy(() => import('@/pages/AdminGiftCardSalesPage'));
const AdminCorporateInquiriesPage = lazy(() => import('@/pages/AdminCorporateInquiriesPage'));
const AdminBrandsPage = lazy(() => import('@/pages/AdminBrandsPage'));
const AdminCustomersPage = lazy(() => import('@/pages/AdminCustomersPage'));
const AdminSettingsPage = lazy(() => import('@/pages/AdminSettingsPage'));
const AdminGeneralInquiriesPage = lazy(() => import('@/pages/AdminGeneralInquiriesPage'));
const AdminWalletManagementPage = lazy(() => import('@/pages/AdminWalletManagementPage'));
const AdminSubHubPage = lazy(() => import('@/pages/AdminSubHubPage'));


// We take over scroll restoration entirely ourselves (see ScrollManager
// below), because the browser's built-in 'auto' restoration has two
// problems in a client-rendered app like this one:
//  1. It fires before async content (data fetches, images) has finished
//     loading, so it often restores to the wrong spot on a page that's
//     still growing — which is why refreshing could still lose position.
//  2. It doesn't know the difference between "user clicked a link"
//     (should scroll to top) and "user pressed Back" (should restore),
//     so relying on it produces inconsistent, occasionally jerky results.
// Handing control to 'manual' lets us decide exactly what happens on
// every navigation, and back it with sessionStorage so it also survives
// a hard refresh.
if (typeof window !== 'undefined' && 'scrollRestoration' in window.history) {
  window.history.scrollRestoration = 'manual';
}

const SCROLL_KEY_PREFIX = 'scrollpos:';

function readSavedScroll(key: string): number | null {
  try {
    const raw = sessionStorage.getItem(SCROLL_KEY_PREFIX + key);
    return raw === null ? null : Number(raw);
  } catch {
    return null; // sessionStorage unavailable (private browsing, etc.)
  }
}

function saveScroll(key: string, y: number) {
  try {
    sessionStorage.setItem(SCROLL_KEY_PREFIX + key, String(y));
  } catch {
    // storage full/unavailable — restoration just won't be perfect, no crash
  }
}

// Events that count as "the user has taken over scrolling". Deliberately
// input-device events, not 'scroll' itself — a 'scroll' event fires just
// as much from our own snap() calls as from the user, so it can't be used
// to distinguish the two. wheel/touchstart/keydown only fire from an
// actual person at the input device.
const USER_INPUT_EVENTS = ['wheel', 'touchstart', 'keydown'] as const;

// Scrolls to `target` and keeps re-asserting it for as long as the page's
// own height keeps changing under us. This is what makes restoration
// reliable (and jerk-free) even on pages with async data fetches (e.g.
// HomePage's useBrands()) that resolve well after mount and grow the
// page — a single scrollTo call, or even a fixed handful of rAF retries,
// gets overridden by that late layout shift once it lands.
//
// IMPORTANT: the first write happens synchronously (not inside a rAF/RO
// callback). The caller always invokes this from a useLayoutEffect, which
// React guarantees runs after the DOM is updated but before the browser
// paints. Writing the scroll position synchronously there means the very
// first paint the user sees already has the correct position baked in —
// nothing to visibly snap to. Only the *follow-up* corrections (needed
// because async content can still grow the page after that first paint)
// are driven by ResizeObserver, since those genuinely have to wait for
// layout to change before they can do anything useful.
//
// USER-TAKEOVER: those follow-up ResizeObserver corrections used to be
// able to fire up to ~1-2s after load (whenever a late font/image/brand
// fetch resolves and shifts layout) with no awareness that the user had
// already scrolled away in the meantime — yanking them back to the stale
// `target` and producing a jarring down-then-up jerk. We now listen for
// the first real input-device event (wheel, touch, or key) and treat it
// as "the user has taken over": the moment one fires, we stop snapping
// and tear the observer down immediately, so restoration only ever
// fights layout shift and never fights the user.
function restoreScroll(target: number) {
  const root = document.documentElement;
  root.classList.add('disable-smooth-scroll');

  let settleTimer: number;
  let cancelled = false;
  let lastHeight = document.body.scrollHeight;

  const snap = () => {
    if (cancelled) return;
    window.scrollTo({ top: target, behavior: 'instant' as ScrollBehavior });
  };

  const finish = () => {
    if (cancelled) return;
    cancelled = true;
    ro.disconnect();
    clearTimeout(settleTimer);
    root.classList.remove('disable-smooth-scroll');
    USER_INPUT_EVENTS.forEach((evt) => window.removeEventListener(evt, finish));
  };

  const ro = new ResizeObserver(() => {
    // Previously this retried a fixed 10 animation frames (~160ms) and gave
    // up. That's fine for content that's already in the DOM, but pages with
    // a real network fetch (brand lists, product data, etc.) can easily grow
    // their height well past 160ms after mount, which let the old version
    // exhaust its retries before the fetch even resolved — the page would
    // then settle taller than the restored position, producing a visible
    // jump. Watching document.body directly removes the guesswork: we keep
    // re-snapping while the page is genuinely still growing, and only stop
    // once 400ms pass with no further growth — or the user starts
    // scrolling themselves, whichever comes first.
    //
    // GROWTH-ONLY GUARD: only call snap() when scrollHeight has actually
    // increased since the last check. A resize that shrinks or holds
    // steady (a skeleton settling into its final measured height, a card
    // row losing a couple of reserved pixels, etc.) does NOT make `target`
    // stale — there's nothing to correct. The browser's own scroll
    // anchoring already keeps the viewport visually stable for those
    // off-screen resizes; forcibly re-running scrollTo on top of that
    // fights the anchoring correction and is exactly what produced the
    // visible up/down jerk. Only real growth (late content pushing
    // `target` further down the page) needs an active re-snap.
    const newHeight = document.body.scrollHeight;
    const grew = newHeight > lastHeight;
    lastHeight = newHeight;

    if (grew) snap();
    clearTimeout(settleTimer);
    settleTimer = window.setTimeout(finish, 400);
  });

  // `finish` doubles as the input handler: the very first wheel/touch/key
  // event cancels all further snapping and cleans everything up. `once:
  // true` is just a belt-and-suspenders — finish() itself also removes
  // all three listeners on first call, however it was triggered.
  USER_INPUT_EVENTS.forEach((evt) =>
    window.addEventListener(evt, finish, { passive: true, once: true })
  );

  snap(); // synchronous first write — no visible jump
  ro.observe(document.body);
  settleTimer = window.setTimeout(finish, 400);
}

function ScrollManager() {
  const location = useLocation();
  const navType = useNavigationType(); // 'PUSH' | 'REPLACE' | 'POP'
  const isFirstRender = useRef(true);

  // Continuously persist the scroll position of the *current* entry (to
  // sessionStorage, not just memory) so it survives both in-app navigation
  // and a hard refresh of the tab.
  useLayoutEffect(() => {
    const key = location.key;
    let frame = 0;
    const persist = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => saveScroll(key, window.scrollY));
    };
    window.addEventListener('scroll', persist, { passive: true });
    // Also catch the final position right as the tab closes/reloads, in
    // case the last scroll event's rAF never got to run.
    window.addEventListener('beforeunload', persist);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', persist);
      window.removeEventListener('beforeunload', persist);
    };
  }, [location.key]);

  // Decide what to do with scroll position whenever the route changes —
  // including the very first render, which covers hard refreshes.
  useLayoutEffect(() => {
    const saved = readSavedScroll(location.key);

    if (isFirstRender.current) {
      isFirstRender.current = false;
      // Hard refresh (or very first load of the app): restore the exact
      // spot the user was at on this entry, if we have one saved.
      if (saved !== null) restoreScroll(saved);
      return;
    }

    if (navType === 'POP') {
      // Back/Forward: restore the exact position that entry had when the
      // user left it — this now works even if the entry we're returning
      // to was itself refreshed at some point, since it's read from
      // sessionStorage rather than an in-memory map.
      restoreScroll(saved ?? 0);
    } else {
      // Regular link click (PUSH) or a redirect (REPLACE): always start
      // the new page at the top.
      restoreScroll(0);
    }
  }, [location.pathname, location.key, navType]);

  return null;
}

function ProtectedAdminRoute({ children }: { children: ReactNode }) {
  const { admin, loading } = useAdminAuth();
  // AdminAuthContext now confirms admin status via a Supabase session +
  // an `admins` table lookup, both async — on a hard refresh, `admin`
  // is briefly null while that check is still running. Redirecting on
  // that first render (as before) would bounce a valid admin straight
  // back to the login page every time they refresh the dashboard.
  if (loading) return null;
  if (!admin) return <Navigate to="/admin" replace />;
  return <>{children}</>;
}

// Guards customer-only pages (like /dashboard). Unauthenticated visitors
// are bounced to the homepage instead of seeing the protected page.
function ProtectedCustomerRoute({ children }: { children: ReactNode }) {
  const { session } = useAuth();
  if (!session) return <Navigate to="/" replace />;
  return <>{children}</>;
}

export default function App() {
  const { pathname } = useLocation();
  const isAdmin = pathname.startsWith('/admin');

  // Cart page gets a special footer rule: hidden on mobile, visible on
  // desktop. Every other page keeps the footer visible at all
  // viewport widths — this flag only ever adds `hidden md:block`, it
  // never removes the footer's normal (always-visible) behavior
  // elsewhere.
  const isCartPage = pathname === '/cart';

  return (
    <ToastProvider>
      {/*
        CartProvider now wraps ScrollManager, the navbar/drawer, AND the
        <main>/<Routes> block below. Previously it only wrapped the
        navbar + drawer, so any page component (BrandProductPage,
        CartPage, CheckoutPage, etc.) that called useCart() would throw
        "useCart must be used within CartProvider" the moment it
        rendered outside that scope. Wrapping everything here fixes the
        crash for good.
      */}
      <CustomerAuthProvider>
        <CartProvider>
          <ScrollManager />
          {/*
            This div used to carry its own `min-h-screen`, duplicating the
            min-height: 100vh already declared on #root in index.css. Two
            separately-sized "100vh" boxes nested inside each other is what
            caused the bug: rounding/scrollbar-width differences between
            them let #root's own cream background peek out past this div's
            bottom edge — showing up as a cream-colored patch right above
            the footer, plus an empty gap below the footer on short pages.

            Now #root (in index.css) is the single owner of page height
            via `display:flex; flex-direction:column; min-height:100vh`.
            This div just uses `flex-1` to stretch and exactly fill
            whatever #root gives it — no duplicate height claim, no seam.
          */}
          <div className="flex flex-1 flex-col">
            {!isAdmin && <Navbar />}

            {/*
              pb-16 (mobile only, matches BottomNavigation's own height)
              keeps the fixed/floating bottom nav from ever overlapping
              the tail end of page content or the footer. md:pb-0 removes
              it again once BottomNavigation hides itself (md:hidden) and
              the regular header takes over navigation duties.
            */}
            <main className={`flex-1 ${!isAdmin ? 'pb-16 md:pb-0' : ''}`}>
              <Suspense
                fallback={
                  <div className="flex min-h-[50vh] flex-col items-center justify-center gap-3">
                    <div className="h-8 w-8 animate-spin rounded-full border-2 border-brand-200 border-t-brand-600" />
                    <span className="text-xs font-medium text-slate-400">Loading…</span>
                  </div>
                }
              >
                <Routes>
                  {/* Public marketplace */}
                  <Route path="/" element={<HomePage />} />
                  <Route path="/brands" element={<BrandsPage />} />
                  <Route path="/brand/:slug" element={<BrandProductPage />} />
                  <Route path="/corporate" element={<CorporatePage />} />
                  <Route path="/dashboard" element={<Navigate to="/orders" replace />} />
                  <Route
                    path="/wallet"
                    element={
                      <ProtectedCustomerRoute>
                        <WalletPage />
                      </ProtectedCustomerRoute>
                    }
                  />
                  <Route path="/cart" element={<CartPage />} />
                  <Route path="/checkout" element={<CheckoutPage />} />
                  <Route path="/profile" element={<ProfilePage />} />
                  <Route path="/orders" element={<OrdersPage />} />
                  <Route path="/contact" element={<ContactUs />} />
                  <Route path="/terms" element={<TermsOfUse />} />
                  <Route path="/privacy" element={<PrivacyPolicy />} />
                  <Route path="/faq" element={<FaqPage />} />
                  <Route path="/offer-terms" element={<OfferTerms />} />
                  <Route path="/refund-policy" element={<RefundAndCancellation />} />
                  <Route path="/about" element={<AboutPage />} />
                  <Route path="/how-it-works" element={<HowItWorksPage />} />
                  <Route path="/careers" element={<CareersPage />} />


                  {/* Admin */}
                  <Route
                    path="/admin"
                    element={
                      <AdminAuthProvider>
                        <AdminLoginPage />
                      </AdminAuthProvider>
                    }
                  />
                  <Route path="/admin/reset-password" element={<AdminResetPasswordPage />} />
                  <Route
                    path="/admin/dashboard"
                    element={
                      <AdminAuthProvider>
                        <ProtectedAdminRoute>
                          <AdminDashboardPage />
                        </ProtectedAdminRoute>
                      </AdminAuthProvider>
                    }
                  />
                  <Route
                    path="/admin/customers"
                    element={
                      <AdminAuthProvider>
                        <ProtectedAdminRoute>
                          <AdminCustomersPage />
                        </ProtectedAdminRoute>
                      </AdminAuthProvider>
                    }
                  />
                  <Route
                    path="/admin/gift-card-sales"
                    element={
                      <AdminAuthProvider>
                        <ProtectedAdminRoute>
                          <AdminGiftCardSalesPage />
                        </ProtectedAdminRoute>
                      </AdminAuthProvider>
                    }
                  />
                  <Route
                    path="/admin/corporate-inquiries"
                    element={
                      <AdminAuthProvider>
                        <ProtectedAdminRoute>
                          <AdminCorporateInquiriesPage />
                        </ProtectedAdminRoute>
                      </AdminAuthProvider>
                    }
                  />
                  <Route
                    path="/admin/brands"
                    element={
                      <AdminAuthProvider>
                        <ProtectedAdminRoute>
                          <AdminBrandsPage />
                        </ProtectedAdminRoute>
                      </AdminAuthProvider>
                    }
                  />
                  <Route
                    path="/admin/customer-ledger"
                    element={
                      <AdminAuthProvider>
                        <ProtectedAdminRoute>
                          <AdminCustomerLedgerPage />
                        </ProtectedAdminRoute>
                      </AdminAuthProvider>
                    }
                  />
                  <Route
                    path="/admin/customer-ledger/:customerId"
                    element={
                      <AdminAuthProvider>
                        <ProtectedAdminRoute>
                          <AdminCustomerLedgerPage />
                        </ProtectedAdminRoute>
                      </AdminAuthProvider>
                    }
                  />
                  <Route
                    path="/admin/b2b-customers"
                    element={
                      <AdminAuthProvider>
                        <ProtectedAdminRoute>
                          <AdminB2bCustomersPage />
                        </ProtectedAdminRoute>
                      </AdminAuthProvider>
                    }
                  />
                  <Route
                    path="/admin/b2b-ledger"
                    element={
                      <AdminAuthProvider>
                        <ProtectedAdminRoute>
                          <AdminB2bLedgerPage />
                        </ProtectedAdminRoute>
                      </AdminAuthProvider>
                    }
                  />
                  <Route
                    path="/admin/company-ledger"
                    element={
                      <AdminAuthProvider>
                        <ProtectedAdminRoute>
                          <AdminCompanyLedgerPage />
                        </ProtectedAdminRoute>
                      </AdminAuthProvider>
                    }
                  />
                  <Route
                    path="/admin/upi-direct"
                    element={
                      <AdminAuthProvider>
                        <ProtectedAdminRoute>
                          <AdminUpiDirectPage />
                        </ProtectedAdminRoute>
                      </AdminAuthProvider>
                    }
                  />
                  <Route
                    path="/admin/general-inquiries"
                    element={
                      <AdminAuthProvider>
                        <ProtectedAdminRoute>
                          <AdminGeneralInquiriesPage />
                        </ProtectedAdminRoute>
                      </AdminAuthProvider>
                    }
                  />
                  <Route
                    path="/admin/wallet-management"
                    element={
                      <AdminAuthProvider>
                        <ProtectedAdminRoute>
                          <AdminWalletManagementPage />
                        </ProtectedAdminRoute>
                      </AdminAuthProvider>
                    }
                  />
                  <Route
                    path="/admin/settings"
                    element={
                      <AdminAuthProvider>
                        <ProtectedAdminRoute>
                          <AdminSettingsPage />
                        </ProtectedAdminRoute>
                      </AdminAuthProvider>
                    }
                  />
                  <Route
                    path="/admin/payment-settings"
                    element={
                      <AdminAuthProvider>
                        <ProtectedAdminRoute>
                          <AdminSettingsPage />
                        </ProtectedAdminRoute>
                      </AdminAuthProvider>
                    }
                  />
                  <Route path="/admin/payments" element={<Navigate to="/admin/upi-direct" replace />} />
                  <Route
                    path="/admin/customers-hub"
                    element={
                      <AdminAuthProvider>
                        <ProtectedAdminRoute>
                          <AdminSubHubPage hubKey="customers" />
                        </ProtectedAdminRoute>
                      </AdminAuthProvider>
                    }
                  />
                  <Route
                    path="/admin/accounting-hub"
                    element={
                      <AdminAuthProvider>
                        <ProtectedAdminRoute>
                          <AdminSubHubPage hubKey="accounting" />
                        </ProtectedAdminRoute>
                      </AdminAuthProvider>
                    }
                  />
                  <Route
                    path="/admin/orders-hub"
                    element={
                      <AdminAuthProvider>
                        <ProtectedAdminRoute>
                          <AdminSubHubPage hubKey="orders" />
                        </ProtectedAdminRoute>
                      </AdminAuthProvider>
                    }
                  />
                  <Route
                    path="/admin/inquiries-hub"
                    element={
                      <AdminAuthProvider>
                        <ProtectedAdminRoute>
                          <AdminSubHubPage hubKey="inquiries" />
                        </ProtectedAdminRoute>
                      </AdminAuthProvider>
                    }
                  />
                  <Route
                    path="/admin/payments-hub"
                    element={
                      <AdminAuthProvider>
                        <ProtectedAdminRoute>
                          <AdminSubHubPage hubKey="payments" />
                        </ProtectedAdminRoute>
                      </AdminAuthProvider>
                    }
                  />
                  <Route
                    path="/admin/brands-hub"
                    element={
                      <AdminAuthProvider>
                        <ProtectedAdminRoute>
                          <AdminSubHubPage hubKey="brands" />
                        </ProtectedAdminRoute>
                      </AdminAuthProvider>
                    }
                  />

                  <Route path="*" element={<NotFoundPage />} />
                </Routes>
              </Suspense>
            </main>

            {/*
              Footer is visible everywhere by default. The one exception
              is /cart on mobile: `hidden md:block` removes it below the
              `md` breakpoint and restores it at `md` and up, so desktop
              /cart still shows the footer while mobile /cart does not.
              No wrapper classes are applied on any other route, so the
              footer's own default display is untouched elsewhere.
            */}
            {!isAdmin && (
              <div className={isCartPage ? 'hidden md:block' : undefined}>
                <Footer />
              </div>
            )}
            {!isAdmin && <BottomNavigation />}
          </div>
        </CartProvider>
      </CustomerAuthProvider>
    </ToastProvider>
  );
}
