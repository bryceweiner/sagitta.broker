// A render error in one page stays in that page: the shell, the nav and the wallet keep working, and moving to
// another route clears it. Without this a single throw (a share link with an absurd ?amt=, say) unmounts the root.
import { Component, type ErrorInfo, type ReactNode } from "react";
import { Link } from "react-router-dom";

type Props = { children: ReactNode; /** Changes when the route does, which clears the error. */ resetKey: string };
type State = { error: Error | null; key: string };

export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null, key: this.props.resetKey };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return props.resetKey !== state.key ? { error: null, key: props.resetKey } : null;
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("page crashed", error, info.componentStack);
  }

  override render(): ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <div className="empty" role="alert">
        <div className="display empty-title">That page tripped.</div>
        <p>Something on it broke while drawing. Nothing was sent, and your wallet is fine.</p>
        <span className="btn-row">
          <button type="button" className="btn" onClick={() => window.location.reload()}>
            Reload
          </button>
          <Link className="btn" to="/">
            Back to markets
          </Link>
        </span>
      </div>
    );
  }
}
