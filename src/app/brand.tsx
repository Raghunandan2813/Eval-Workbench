// The name with its red tick box, on every page.
export function Brand() {
  return (
    <span className="brand">
      <svg viewBox="0 0 38 38" fill="none" aria-hidden="true">
        <path
          d="M24 5Q11 4 5 6L4 32Q19 31 31 32L32 17"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M7 15Q11 14 16 20Q23 10 36 2L37 3Q24 14 17 28L15 28Q11 19 7 17Z"
          fill="currentColor"
        />
      </svg>
      Eval Workbench
    </span>
  );
}

// The drawing stays still and only its eyes, paw and tick move, so a slow
// phone never draws its paper grain again.
export function Cat({ loading }: { loading?: "lazy" }) {
  return (
    <div className="cat" aria-hidden="true">
      <img src="/cat.svg" alt="" width={500} height={414} loading={loading} />
      <span className="cat-eyes">
        <svg viewBox="149.2 157.8 116.1 39.7">
          <ellipse cx="161" cy="177" rx="11.8" ry="19.2" />
          <ellipse cx="253" cy="178" rx="12.3" ry="19.5" />
          <ellipse cx="157" cy="169" rx="3.8" ry="4.5" fill="#fff9ea" />
          <ellipse cx="249" cy="170" rx="3.8" ry="4.5" fill="#fff9ea" />
        </svg>
      </span>
      <svg className="cat-tick" viewBox="0 0 500 414">
        <path d="M187 310L195 324Q201 316 211 306" pathLength="1" />
      </svg>
      <img
        className="cat-paw"
        src="/cat-paw.svg"
        alt=""
        width={500}
        height={414}
        loading={loading}
      />
    </div>
  );
}
