import type {} from '../src/server/express.js';
/// <reference path="../src/server/express.d.ts" />
import { app } from '../src/server/app.js';

// Catch all /api/* requests and dispatch them through the existing Express router.
export default app;
