import { Suspense, lazy } from 'react';
import { HashRouter, Navigate, Route, Routes } from 'react-router-dom';
import { Spinner } from './components/ui';
import { HomeScreen } from './screens/Home';

/**
 * Routes are code-split so the landing page does not carry the Supabase client or
 * the replay engine. At a tournament several devices load this at once over one
 * access point, and the home screen is the only thing all of them need.
 *
 * Hash routing on purpose: the URL gets typed by hand or scanned from a QR code,
 * and hash routes never 404 on a deep link however the app is served.
 */
const RefereeScreen = lazy(() =>
  import('./screens/Referee').then((m) => ({ default: m.RefereeScreen })),
);
const CameraScreen = lazy(() =>
  import('./screens/Camera').then((m) => ({ default: m.CameraScreen })),
);
const DemoScreen = lazy(() => import('./screens/Demo').then((m) => ({ default: m.DemoScreen })));

function Loading() {
  return (
    <div className="flex h-full items-center justify-center p-10 text-ink-400">
      <Spinner className="size-6" />
    </div>
  );
}

export function App() {
  return (
    <HashRouter>
      <Suspense fallback={<Loading />}>
        <Routes>
          <Route path="/" element={<HomeScreen />} />
          <Route path="/ref/:code" element={<RefereeScreen />} />
          <Route path="/camera/:code" element={<CameraScreen />} />
          <Route path="/demo" element={<DemoScreen />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </HashRouter>
  );
}
