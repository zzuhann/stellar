declare namespace Express {
  interface Request {
    // Set by validateRequest({ query }); each controller narrows it with z.infer
    validatedQuery?: unknown;
  }
}
