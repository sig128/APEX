import { lazy, Suspense } from 'react'
import { Routes, Route, Navigate, useParams } from 'react-router-dom'
import { isSport } from './lib/sport.js'
import { isNative } from './lib/native.js'
import { AuthProvider } from './context/AuthContext.jsx'
import { BillingProvider } from './context/BillingContext.jsx'
import { SportsConfigProvider } from './context/SportsConfigContext.jsx'
import { Shell } from './ui/Shell.jsx'
import { Skeleton } from './ui/Bits.jsx'
import { HomePage } from './pages/HomePage.jsx'
import { PropsPage } from './pages/PropsPage.jsx'
import { GamePage } from './pages/GamePage.jsx'
import { PropPage } from './pages/PropPage.jsx'
import { PlayerPage } from './pages/PlayerPage.jsx'
import { LivePage } from './pages/LivePage.jsx'
import { SlipPage } from './pages/SlipPage.jsx'
import { PicksPage, JoinGroupPage } from './pages/PicksPage.jsx'
import { UserPage } from './pages/UserPage.jsx'
import { LoginPage } from './pages/LoginPage.jsx'
import { NotFound } from './pages/NotFound.jsx'

// Less-visited pages load on demand.
const page = (load, name) => lazy(() => load().then((m) => ({ default: m[name] })))
const MePage = page(() => import('./pages/MePage.jsx'), 'MePage')
const LiveSlipPage = page(() => import('./pages/LiveSlipPage.jsx'), 'LiveSlipPage')
const ContestsPage = page(() => import('./pages/ContestsPage.jsx'), 'ContestsPage')
const KellyPage = page(() => import('./pages/KellyPage.jsx'), 'KellyPage')
const ToolsPage = page(() => import('./pages/ToolsPage.jsx'), 'ToolsPage')
const SimPage = page(() => import('./pages/SimPage.jsx'), 'SimPage')
const BuilderPage = page(() => import('./pages/BuilderPage.jsx'), 'BuilderPage')
const BestPage = page(() => import('./pages/BestPage.jsx'), 'BestPage')
const CheckPage = page(() => import('./pages/CheckPage.jsx'), 'CheckPage')
const LockPage = page(() => import('./pages/LockPage.jsx'), 'LockPage')
const PricingPage = page(() => import('./pages/PricingPage.jsx'), 'PricingPage')
const AccountPage = page(() => import('./pages/AccountPage.jsx'), 'AccountPage')
const AdminPage = page(() => import('./pages/AdminPage.jsx'), 'AdminPage')
const AdminModelTestPage = page(() => import('./pages/AdminModelTestPage.jsx'), 'AdminModelTestPage')
const DvpPage = page(() => import('./pages/DvpPage.jsx'), 'DvpPage')
const AnalyzerPage = page(() => import('./pages/AnalyzerPage.jsx'), 'AnalyzerPage')
const AdminSportsPage = page(() => import('./pages/AdminSportsPage.jsx'), 'AdminSportsPage')
const CalibrationPage = page(() => import('./pages/CalibrationPage.jsx'), 'CalibrationPage')
const LegalPage = page(() => import('./pages/LegalPage.jsx'), 'LegalPage')
const LearnPage = page(() => import('./pages/LearnPage.jsx'), 'LearnPage')
const BreakdownPage = page(() => import('./pages/BreakdownPage.jsx'), 'BreakdownPage')
const BreakdownDemoPage = page(() => import('./pages/BreakdownPage.jsx'), 'BreakdownDemoPage')

/** League pages: an unknown league is a not-found, not an empty board. */
function League({ children }) {
  const { sport } = useParams()
  return isSport(sport) ? children : <NotFound />
}

const wait = (
  <div className="container page">
    <Skeleton rows={6} />
  </div>
)

export function App() {
  return (
    <AuthProvider>
      <BillingProvider>
        <Shell>
          <Suspense fallback={wait}>
            <Routes>
              <Route path="/" element={<HomePage />} />
              <Route path="/nfl" element={<Navigate to="/" replace />} />
              <Route path="/nfl/slip" element={<SlipPage />} />
              <Route path="/slip" element={<SlipPage />} />
              <Route path="/lock" element={<LockPage />} />
              <Route path="/:sport" element={<League><HomePage /></League>} />
              <Route path="/:sport/props" element={<League><PropsPage /></League>} />
              <Route path="/:sport/best" element={<League><BestPage /></League>} />
              <Route path="/:sport/game/:id" element={<League><GamePage /></League>} />
              <Route path="/:sport/prop/:id" element={<League><PropPage /></League>} />
              <Route path="/:sport/player/:id" element={<League><PlayerPage /></League>} />
              <Route path="/:sport/live" element={<League><LivePage /></League>} />
              <Route path="/:sport/dvp" element={<League><DvpPage /></League>} />
              <Route path="/:sport/lock" element={<League><LockPage /></League>} />
              <Route path="/picks" element={<PicksPage />} />
              <Route path="/picks/join/:code" element={<JoinGroupPage />} />
              <Route path="/u/:handle" element={<UserPage />} />
              <Route path="/me" element={<MePage />} />
              <Route path="/me/live" element={<LiveSlipPage />} />
              <Route path="/me/breakdown/:id" element={<BreakdownPage />} />
              <Route path="/tools/breakdown" element={<BreakdownDemoPage />} />
              <Route path="/learn" element={<LearnPage />} />
              <Route path="/contests" element={isNative() ? <Navigate to="/" replace /> : <ContestsPage />} />
              <Route path="/kelly" element={<KellyPage />} />
              <Route path="/tools" element={<ToolsPage />} />
              <Route path="/tools/sim" element={<SimPage />} />
              <Route path="/tools/builder" element={<BuilderPage />} />
              <Route path="/tools/check" element={<CheckPage />} />
              <Route path="/calibration" element={<CalibrationPage />} />
              <Route path="/pricing" element={<PricingPage />} />
              <Route path="/consent" element={<LegalPage doc="consent" />} />
              <Route path="/terms" element={<LegalPage doc="terms" />} />
              <Route path="/privacy" element={<LegalPage doc="privacy" />} />
              <Route path="/support" element={<LegalPage doc="support" />} />
              <Route path="/account" element={<AccountPage />} />
              <Route path="/login" element={<LoginPage />} />
              {/* the analyzer's pages: /apex, /apex/games, /apex/today */}
              <Route path="/apex/*" element={<AnalyzerPage />} />
              <Route path="/admin" element={<AdminPage />} />
              <Route path="/admin/model-test" element={<AdminModelTestPage />} />
              <Route
                path="/adminn"
                element={
                  <SportsConfigProvider>
                    <AdminSportsPage />
                  </SportsConfigProvider>
                }
              />
              <Route path="*" element={<NotFound />} />
            </Routes>
          </Suspense>
        </Shell>
      </BillingProvider>
    </AuthProvider>
  )
}
