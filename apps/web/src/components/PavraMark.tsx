import type { SVGProps } from "react";

export function PavraMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M9.6 5.2C10.4 9.2 9.9 14.5 7.8 18.8C7.1 20.1 5.6 19.8 5.9 18.1C6.5 14.6 8.3 11.2 10.6 8.4C12.5 6.1 14.5 4.8 16.4 5.1C18.3 5.4 19.1 7.4 18.7 10.1C18.3 13.1 16.2 15.5 13.6 15.6C12 15.7 11.2 14.6 11.5 13.2C11.9 11.4 14.5 10.5 19.4 10.2"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
