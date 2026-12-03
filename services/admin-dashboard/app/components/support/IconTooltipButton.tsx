// app/components/support/IconTooltipButton.tsx
"use client";

import * as React from "react";
import { Button, type ButtonProps } from "@/src/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/src/ui/tooltip";

interface IconTooltipButtonProps extends Omit<ButtonProps, "aria-label"> {
  /** Used as both the accessible name and the tooltip text. */
  label: string;
}

/** Icon-only ghost button; the label is its accessible name and its tooltip. */
export const IconTooltipButton = React.forwardRef<HTMLButtonElement, IconTooltipButtonProps>(
  ({ label, children, ...props }, ref) => (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button ref={ref} type="button" variant="ghost" size="icon" aria-label={label} {...props}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  ),
);
IconTooltipButton.displayName = "IconTooltipButton";
