import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { FileInfoWindow } from "./components/FileInfoWindow";
import { currentWindowLabel } from "./api";
import "./styles.css";

const label = currentWindowLabel();
const FILEINFO = "fileinfo-";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {label?.startsWith(FILEINFO) ? (
      <FileInfoWindow interceptId={label.slice(FILEINFO.length)} />
    ) : (
      <App />
    )}
  </React.StrictMode>
);
