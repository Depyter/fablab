// Minimal Quint module for the packaging demo: one bounded counter.
module demo {
  var x: int

  pure def nonneg: bool = x >= 0

  action init = all {
    x' = 0,
  }

  action step = all {
    x' = if (x < 3) x + 1 else x,
  }

  invariant nonneg_inv = nonneg
}
