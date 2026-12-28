interface MarkProps {
  size?: number
  className?: string
}

/** Below this size the simplified drawing stays legible where the full one does not. */
const SMALL_MARK_MAX = 32

/**
 * Farledge brand mark: an f leans over a high
 * railing, looking down on hills and a low moon.
 * Same geometry as src-tauri/icons/icon.svg and icon-small.svg, cropped closer to the tile.
 */
export function FarledgeMark({ size = 28, className }: MarkProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="57 57 910 910"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="farledge-sky" x1="512" y1="100" x2="512" y2="924" gradientUnits="userSpaceOnUse">
          <stop stopColor="#ea7f50" />
          <stop offset="1" stopColor="#f3ac70" />
        </linearGradient>
        <clipPath id="farledge-clip">
          <rect x="100" y="100" width="824" height="824" rx="186" />
        </clipPath>
      </defs>
      <g clipPath="url(#farledge-clip)">
        <rect x="100" y="100" width="824" height="824" fill="url(#farledge-sky)" />
        {size <= SMALL_MARK_MAX ? <SmallScene /> : <FullScene />}
      </g>
    </svg>
  )
}

function FullScene() {
  return (
    <>
      <path d="M100 800C300 790 420 730 560 742S800 700 960 640V960H100z" fill="#cf5f40" />
      <path d="M100 880C340 850 560 850 700 800S880 790 960 770V960H100z" fill="#a63f33" />
      <circle cx="716" cy="640" r="50" fill="#fff0d2" />
      <path d="M90 490C363 483 647 479 940 482L940 458C647 453 363 452 90 458z" fill="#3a1a22" />
      <path d="M615 371C608 337 598 307 582 283C566 259 543 242 517 236C492 229 463 233 439 247C414 261 393 284 375 314C357 343 343 380 333 423C322 466 314 515 309 570C304 625 301 686 300 751C300 817 300 887 301 960L343 960C342 887 342 817 344 752C345 688 349 628 355 575C361 522 369 475 380 436C391 396 405 364 419 340C434 316 450 301 465 291C479 282 493 278 509 280C525 281 542 288 561 302C579 317 598 340 609 373z" fill="#3a1a22" />
    </>
  )
}

function SmallScene() {
  return (
    <>
      <path d="M100 860C400 850 620 800 960 720V960H100z" fill="#a63f33" />
      <circle cx="730" cy="650" r="82" fill="#fff0d2" />
      <path d="M90 438H940V506H90z" fill="#3a1a22" />
      <path d="M680 367C670 324 656 287 636 256C615 226 587 205 554 195C521 186 484 190 453 207C422 223 396 251 375 284C354 318 338 358 325 404C312 451 302 503 296 561C289 619 286 682 284 749C282 816 282 887 282 960L378 960C378 887 378 817 380 751C382 686 385 626 391 572C397 518 406 470 417 430C428 391 442 359 457 335C471 311 486 297 499 289C512 281 523 277 537 278C551 278 569 284 590 299C611 314 634 340 648 377z" fill="#3a1a22" />
    </>
  )
}
