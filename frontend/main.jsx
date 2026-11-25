import React from 'react';
import { createRoot } from 'react-dom/client';
import Console from './console.jsx';
import { mountPage } from '../public/app.js';

const page = document.body.dataset.page;
if (page === 'console') {
  const root = document.getElementById('app-root');
  if (!root) throw new Error('Console root element is missing');
  createRoot(root).render(<Console />);
} else {
  mountPage(page);
}
