/**
 * A route group. Each group validates requests with the shared hook, so a bad parameter gets
 * the same error body whichever group it reaches.
 */
import { OpenAPIHono } from '@hono/zod-openapi';
import { validationHook } from './errors.ts';

export const router = () => new OpenAPIHono({ defaultHook: validationHook });
