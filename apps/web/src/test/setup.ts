import '@testing-library/jest-dom';
import { getRoles } from '@testing-library/react';

// jsdom parses its default style sheet, and Testing Library builds its role table, on first use.
// Do it once here: otherwise the first test of every file pays for it out of its own time limit.
getRoles(document.body);
window.getComputedStyle(document.body);
