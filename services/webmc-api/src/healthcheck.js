try {
  const response = await fetch(`http://127.0.0.1:${process.env.PORT || 8080}/readyz`, {
    signal: AbortSignal.timeout(4000),
  });
  await response.body?.cancel();
  process.exitCode = response.ok ? 0 : 1;
} catch { process.exitCode = 1; }
