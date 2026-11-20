import React from 'react';
import { createRoot } from 'react-dom/client';
import Console from './console.jsx';

const root = document.getElementById('app-root');
if (!root) throw new Error('Console root element is missing');
createRoot(root).render(<Console />);
