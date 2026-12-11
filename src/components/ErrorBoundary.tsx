import { Component, type ErrorInfo, type ReactNode } from 'react';
import { RotateCcw } from 'lucide-react';

/** Everything the big screen keeps about the current game and its phone room (not the played-cards list). */
const GAME_KEYS = ['charades:v2', 'charades:room', 'charades:room-token'];

interface Props {
  /** The phone remote has no game of its own to reset; it just reloads. */
  remote: boolean;
  children: ReactNode;
}

/**
 * If a screen fails to draw, show a way out instead of a blank page. On the big screen that is
 * "reset game": a saved game that can't be drawn would otherwise fail again on every reload.
 */
export default class ErrorBoundary extends Component<Props, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('render failed:', error, info.componentStack);
  }

  private recover = () => {
    if (!this.props.remote) {
      try {
        for (const key of GAME_KEYS) localStorage.removeItem(key);
      } catch {
        // storage blocked: the reload alone is the best we can do
      }
    }
    location.reload();
  };

  render() {
    if (!this.state.failed) return this.props.children;
    const { remote } = this.props;
    return (
      <div className="remote">
        <main className="remote__main">
          <div className="remote__card" role="alert">
            <h1 className="remote__title">אופס, משהו השתבש</h1>
            <p className="remote__note">
              {remote ? 'רעננו את הדף כדי להתחבר מחדש למסך.' : 'אפשר לאפס את המשחק ולהתחיל מחדש. הקבוצות והניקוד של המשחק הנוכחי יימחקו.'}
            </p>
            <button className="cta" type="button" onClick={this.recover}>
              {remote ? 'רענון' : 'איפוס המשחק'} <RotateCcw size={20} />
            </button>
          </div>
        </main>
      </div>
    );
  }
}
