import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles.css";

// Mount the React app into the single root element from index.html.
ReactDOM.createRoot(document.getElementById("root")).render(
  // StrictMode helps catch unsafe patterns during development.
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
