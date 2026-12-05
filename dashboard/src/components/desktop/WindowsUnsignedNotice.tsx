import styles from "./WindowsUnsignedNotice.module.css";

export function WindowsUnsignedNotice({
  variant,
  browserHref = "/dashboard",
  checksumsHref,
}: {
  variant: "editorial" | "landing";
  browserHref?: string;
  checksumsHref?: string | null;
}) {
  return (
    <aside
      className={styles.notice}
      data-variant={variant}
      aria-label="Windows verification notice"
    >
      <p className={styles.lead}>
        <strong>Not yet verified by Microsoft.</strong> This installer is not yet signed with a
        certificate Microsoft verifies, so Windows does not recognize its publisher and warns twice
        before installing:
      </p>
      <ol className={styles.steps}>
        <li>
          If your browser says the file is not commonly downloaded, choose <strong>Keep</strong>,
          then <strong>Keep anyway</strong>.
        </li>
        <li>
          When you open it, Windows SmartScreen says &ldquo;Windows protected your PC&rdquo; with an
          unknown publisher. Choose <strong>More info</strong>, then <strong>Run anyway</strong>.
        </li>
      </ol>
      <p className={styles.sac}>
        If Smart App Control is on, Windows blocks this build and offers no way to run it. Keep
        Smart App Control on and <a href={browserHref}>use Hivra in your browser</a> until the
        signed build is ready.
      </p>
      {checksumsHref ? (
        <p className={styles.checksums}>
          <a href={checksumsHref} target="_blank" rel="noopener noreferrer">
            SHA-256 checksums
          </a>
        </p>
      ) : null}
    </aside>
  );
}
