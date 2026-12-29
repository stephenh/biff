import { Component, useState, type CSSProperties, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Link, Redirect, Route, Switch, useLocation, useSearch } from "wouter";
import { WorkingCopies } from "../workingCopies/WorkingCopies";
import { PullRequests } from "../inbox/PullRequests";
import { WorkingCopyReview } from "../workingCopies/WorkingCopyReview";
import { PullRequestReview } from "../pullRequests/PullRequestReview";
import { CollapseDeletedContext, ReadingTypographyContext, useReadingSettings } from "./Settings";
import { WorkingCopyCollaboration } from "../workingCopies/WorkingCopyCollaboration";
import { useNavigationShortcuts } from "../navigation/useNavigationShortcuts";
import { ReloadNotice } from "./ReloadNotice";
import { NavigationTarget, ShellNavigation } from "./ShellNavigation";
import { pullRequestRoute, workingCopyRoute } from "../navigation/fileRoute";
import "./style.css";
import { MobilePullRequest, MobileReviews, MobileSession } from "../mobile/MobileReviews";

/** A plain SPA shell: every review has a normal URL and browser history. */
function App() {
  useNavigationShortcuts();
  const reading = useReadingSettings();
  const [navigationTarget, setNavigationTarget] = useState<HTMLDivElement | null>(null);
  const style = {
    "--biff-code-font": `'${reading.settings.font}', monospace`,
    "--biff-code-size": `${reading.settings.size}px`,
    "--biff-code-line-height": `${Math.round(reading.settings.size * 1.6)}px`,
  } as CSSProperties;

  return (
    <NavigationTarget value={setNavigationTarget}>
      <div className="shell" style={style}>
        <ShellNavigation target={navigationTarget} reading={reading} />
        <ReadingTypographyContext value={reading.settings}>
          <CollapseDeletedContext value={reading.settings.collapseDeleted}>
            <ErrorBoundary>
              <Switch>
                <Route path="/">
                  <Redirect to="/workspaces" />
                </Route>
                <Route path="/workspaces">
                  <WorkingCopies />
                </Route>
                <Route path={workingCopyRoute}>
                  {(params) => <WorkingCopyRoute key={params.id} id={params.id!} />}
                </Route>
                <Route path="/prs">
                  <PullRequests />
                </Route>
                <Route path="/needs-review">
                  <PullRequests />
                </Route>
                <Route path={pullRequestRoute}>
                  {(params) => (
                    <PullRequestReview
                      key={`${params.owner}/${params.repo}/${params.number}`}
                      owner={params.owner!}
                      repo={params.repo!}
                      number={params.number!}
                    />
                  )}
                </Route>
                <Route>
                  <div className="empty-state">
                    <h1>Page not found</h1>
                    <Link href="/workspaces">Working Copies</Link>
                  </div>
                </Route>
              </Switch>
            </ErrorBoundary>
          </CollapseDeletedContext>
        </ReadingTypographyContext>
      </div>
    </NavigationTarget>
  );
}

/**
 * Show a page's render error, such as from a malformed patch, in place of the page, so the rest of
 * the app keeps working.
 */
class ErrorBoundary extends Component<{ children: ReactNode }, { error?: string }> {
  state: { error?: string } = {};
  static getDerivedStateFromError(error: Error) {
    return { error: error.message };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(error, info.componentStack);
  }
  render() {
    return this.state.error ? (
      <div className="empty-state" role="alert">
        <h2>Could not render this review</h2>
        <p>{this.state.error}</p>
        <a href="/workspaces">Return to working copies</a>
      </div>
    ) : (
      this.props.children
    );
  }
}

/** Collaboration attaches to the working-copy URL rather than owning a separate viewing mode. */
function WorkingCopyRoute(props: { id: string }) {
  const review = new URLSearchParams(useSearch()).get("review");
  return review ? (
    <WorkingCopyCollaboration key={review} id={review} workingCopyId={props.id} />
  ) : (
    <WorkingCopyReview id={props.id} />
  );
}

/**
 * Tell the browser which app to install when the reader adds the page to their home screen.
 *
 * From a mobile page, the reader installs an app that opens the agent reviews. That app covers only
 * the mobile pages. From any other page, they install one that opens My PRs and covers all of Biff,
 * so the browser's toolbar stays hidden. The link changes as the reader moves between pages, so
 * `index.html` can't hold it.
 */
function InstallableApp() {
  const [location] = useLocation();
  const mobile = /^\/mobile(\/|$)/.test(location);
  // React moves this link into the document's head.
  return <link rel="manifest" href={mobile ? "/mobile.webmanifest" : "/biff.webmanifest"} />;
}

createRoot(document.getElementById("root")!).render(
  <>
    <InstallableApp />
    <ReloadNotice />
    <Switch>
      <Route path="/mobile">
        <ErrorBoundary>
          <MobileReviews />
        </ErrorBoundary>
      </Route>
      <Route path="/mobile/pr/:owner/:repo/:number">
        {(params) => (
          <ErrorBoundary key={`${params.owner}/${params.repo}/${params.number}`}>
            <MobilePullRequest
              pr={{ repo: `${params.owner}/${params.repo}`, number: Number(params.number) }}
            />
          </ErrorBoundary>
        )}
      </Route>
      <Route path="/mobile/:id">
        {(params) => (
          <ErrorBoundary key={params.id}>
            <MobileSession id={params.id!} />
          </ErrorBoundary>
        )}
      </Route>
      <Route>
        <App />
      </Route>
    </Switch>
  </>,
);
