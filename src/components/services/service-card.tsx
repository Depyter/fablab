import { Link } from "@tanstack/react-router";
import { Image } from "@unpic/react";
import { ManageCard } from "@/components/manage/manage-card";
import { Button } from "@/components/ui/button";

interface ServiceCardProps {
  // required
  slug: string;
  imageSrc: string;
  title: string;
  description: string;
  pricing:
    | {
        type: "FIXED";
        amount: number;
        variants?: Array<{ name: string; amount: number }>;
      }
    | {
        type: "FABRICATION";
        setupFee: number;
        unitName: string;
        timeRate: number;
        variants?: Array<{ name: string; setupFee: number; timeRate: number }>;
      };

  // optional
  imageAlt?: string;
  badgeText?: string;
  badgeVariant?:
    | "default"
    | "secondary"
    | "destructive"
    | "outline"
    | "ghost"
    | "link";
  buttonText?: string;
  showBadge?: boolean;
  className?: string;
}

export function ServiceCard({
  slug,
  imageSrc,
  title,
  description,
  pricing,
  imageAlt = "Service image",
  badgeText = "Featured",
  // badgeVariant = "secondary",
  buttonText = "Edit Service",
  showBadge = true,
  className = "",
}: ServiceCardProps) {
  return (
    <ManageCard
      className={className}
      title={title}
      subtitle={
        <>
          {pricing.type === "FIXED" &&
            `₱${pricing.amount.toFixed(2)} Fixed${
              pricing.variants && pricing.variants.length > 0
                ? ` (+${pricing.variants.length} variant${pricing.variants.length > 1 ? "s" : ""})`
                : ""
            }`}
          {pricing.type === "FABRICATION" &&
            `₱${(pricing.setupFee ?? 0).toFixed(2)} Setup + ₱${pricing.timeRate.toFixed(2)}/${pricing.unitName}${
              pricing.variants && pricing.variants.length > 0
                ? ` (+${pricing.variants.length} variant${pricing.variants.length > 1 ? "s" : ""})`
                : ""
            }`}
        </>
      }
      description={description}
      coverFallback={
        <Image
          layout="fullWidth"
          src={imageSrc}
          alt={imageAlt}
          sizes="(max-width: 768px) 100vw, (max-width: 1200px) 50vw, 33vw"
          className="absolute inset-0 h-full w-full object-cover"
        />
      }
      badgeText={showBadge ? badgeText : undefined}
      badgeClassName="bg-secondary/10 text-secondary-foreground border-secondary/20"
      action={
        <Link
          to="/dashboard/services/$slug/edit"
          params={{ slug }}
          className="w-full block"
        >
          <Button
            size="sm"
            variant="outline"
            className="w-full h-8 text-xs cursor-pointer"
          >
            {buttonText}
          </Button>
        </Link>
      }
    />
  );
}
