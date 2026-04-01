import React, { StrictMode, type ErrorInfo, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import App, { reportRuntimeError } from './App.tsx';
import './index.css';
import VConsole from 'vconsole';
import { registerSW } from 'virtual:pwa-register';

/** Floating debug console (all viewports); Log tab supports per-line copy in vConsole 3.5+. */
new VConsole();

const shouldCheckForSwUpdates = import.meta.env.PROD;

interface RootErrorBoundaryProps {
  children: ReactNode;
}

interface RootErrorBoundaryState {
  hasError: boolean;
  errorText: string;
}

class RootErrorBoundary extends React.Component<RootErrorBoundaryProps, RootErrorBoundaryState> {
  declare props: RootErrorBoundaryProps;
  declare setState: React.Component<RootErrorBoundaryProps, RootErrorBoundaryState>['setState'];

  state: RootErrorBoundaryState = {
    hasError: false,
    errorText: '',
  };

  static getDerivedStateFromError(error: Error): RootErrorBoundaryState {
    return {
      hasError: true,
      errorText: error.message || 'התרחשה שגיאת React לא צפויה',
    };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    const entry = reportRuntimeError('REACT_RENDER_ERROR', error.message || 'React render failure', {
      name: error.name,
      message: error.message,
      stack: error.stack,
      componentStack: errorInfo.componentStack,
    });

    this.setState({
      hasError: true,
      errorText: entry.formatted,
    });
  }

  handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(this.state.errorText);
    } catch {
      // Ignore clipboard failures in the fallback UI.
    }
  };

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div className="min-h-screen bg-slate-50 px-4 py-8">
        <div className="mx-auto max-w-2xl rounded-3xl border border-red-200 bg-white p-6 text-right shadow-lg" dir="rtl">
          <h1 className="text-xl font-bold text-slate-900">האפליקציה נתקלה בשגיאת React</h1>
          <p className="mt-2 text-sm text-slate-600">אפשר להעתיק את הטקסט מהקופסה האדומה בתחתית ולשלוח אותו לבדיקה.</p>
        </div>
        <div className="error-overlay" dir="rtl" role="alert" aria-live="assertive">
          <div className="error-overlay__header">
            <div>
              <p className="error-overlay__title">שגיאת React קריטית</p>
              <p className="error-overlay__meta">המסך הראשי נעצר כדי למנוע קריסה שקטה</p>
            </div>
          </div>
          <pre className="error-overlay__message">{this.state.errorText}</pre>
          <div className="error-overlay__actions">
            <button type="button" onClick={this.handleCopy} className="error-overlay__button error-overlay__button--primary">
              העתק שגיאה
            </button>
          </div>
        </div>
      </div>
    );
  }
}

const updateSW = registerSW({
  immediate: true,
  onNeedRefresh() {
    // Auto update when new version is available
    updateSW(true);
  },
  onOfflineReady() {
    console.log('האפליקציה מוכנה לשימוש ללא אינטרנט');
  },
  onRegisteredSW(_swUrl, registration) {
    if (!registration || !shouldCheckForSwUpdates) {
      return;
    }

    const checkForUpdates = () => {
      registration.update().catch((error) => {
        reportRuntimeError('SW_UPDATE_CHECK_FAILED', 'Failed to check for a new app version', error);
      });
    };

    window.setInterval(checkForUpdates, 60 * 1000);

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        checkForUpdates();
      }
    });

    window.addEventListener('focus', checkForUpdates);
  },
});

const rootEl = document.getElementById('root')!;
type MainWindow = Window & { __APP_REACT_ROOT__?: Root };
const w = window as MainWindow;
const root = w.__APP_REACT_ROOT__ ?? createRoot(rootEl);
w.__APP_REACT_ROOT__ = root;

root.render(
  <StrictMode>
    <RootErrorBoundary>
      <App />
    </RootErrorBoundary>
  </StrictMode>,
);
