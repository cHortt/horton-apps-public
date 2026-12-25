import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './mix.css';
import { MixApp } from './MixApp';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <MixApp />
  </StrictMode>,
);
