import React from "react";
import ReactDOM from "react-dom/client";
import { Monitor } from "./components/Monitor";
import App from "./App";
import { CompleteWindow } from "./components/CompleteWindow";
import { FileInfoWindow } from "./components/FileInfoWindow";
import { currentWindowLabel } from "./api";
import "./styles.css";

const label = currentWindowLabel();
const FILEINFO = "fileinfo-";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {label === "monitor" ? <Monitor /> : label === "complete" ? <CompleteWindow /> : label?.startsWith(FILEINFO) ? (
      <FileInfoWindow interceptId={label.slice(FILEINFO.length)} />
    ) : (
      <App />
    )}
  </React.StrictMode>
);
