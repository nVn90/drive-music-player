import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { polyfill } from 'mobile-drag-drop';
import { scrollBehaviourDragImageTranslateOverride } from 'mobile-drag-drop/scroll-behaviour.js';
import 'mobile-drag-drop/default.css';
import '@fortawesome/fontawesome-free/css/all.min.css';
import '@fontsource-variable/plus-jakarta-sans';
import '@fontsource-variable/outfit';
import Player from './Player';
import './styles.css';

// Polyfill HTML5 Drag and Drop for mobile/touch screens
polyfill({
  dragImageTranslateOverride: scrollBehaviourDragImageTranslateOverride
});

// Register offline service worker so the player shell & assets work without internet
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((err) => {
      console.warn('Service worker registration failed:', err);
    });
  });
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <BrowserRouter>
      <Player />
    </BrowserRouter>
  </React.StrictMode>
);
