// fleet-copy: reclaim@42aebf4 backend/src/middleware/validation.ts
import { Request, Response, NextFunction } from 'express';
import { z, ZodType, ZodError } from 'zod';

/**
 * A string checked by one of the shared validators (`validatePassword` & co. in the app's
 * shared package, which return an error code or null). When it fails, `validate()`
 * answers with that code (`PASSWORD_TOO_SHORT`) instead of the generic `VALIDATION_ERROR`,
 * so the client can say what is wrong — "please check your input" left a user guessing
 * which of three fields broke which rule.
 */
export function codedString(check: (value: string) => string | null) {
  return z.string().superRefine((value, ctx) => {
    const code = check(value);
    if (code) ctx.addIssue({ code: 'custom', message: code, params: { errorCode: code } });
  });
}

export function validate(schema: ZodType, source: 'body' | 'query' | 'params' = 'body') {
  return (req: Request, res: Response, next: NextFunction): void => {
    try {
      const data = schema.parse(req[source]);
      // Express 5 defines `req.query` as a getter on the prototype, so a plain assignment
      // throws in strict mode. An own data property shadows it for all three sources.
      Object.defineProperty(req, source, {
        value: data,
        writable: true,
        configurable: true,
        enumerable: true,
      });
      next();
    } catch (err) {
      if (err instanceof ZodError) {
        // The first failing codedString() field names the error; anything else (a missing
        // or mistyped field — a client bug, not user input) stays generic.
        let code = 'VALIDATION_ERROR';
        for (const issue of err.issues) {
          if (issue.code === 'custom' && typeof issue.params?.errorCode === 'string') {
            code = issue.params.errorCode;
            break;
          }
        }
        res.status(400).json({
          error: code === 'VALIDATION_ERROR' ? 'Validation failed' : code,
          code,
          // zod 4 removed the `.errors` alias; `.issues` is the canonical name.
          details: err.issues.map((e) => ({ field: e.path.join('.'), message: e.message })),
        });
        return;
      }
      next(err);
    }
  };
}
