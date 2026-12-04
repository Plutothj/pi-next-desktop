import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "streamdown/styles.css";
import "./index.css";
import App from "./App";
import { ErrorBoundary } from "./components/error-boundary";
import { ConfirmProvider } from "./components/ui/confirm-dialog";
import { installClipboardFallback } from "./lib/clipboard";

// 剪贴板兜底要赶在首次渲染前装好（第三方 markdown 组件的复制按钮也走它）
installClipboardFallback();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      <ConfirmProvider>
        <App />
      </ConfirmProvider>
    </ErrorBoundary>
  </StrictMode>,
);
