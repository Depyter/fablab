import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import * as React from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { errorMessage, formatCents, formatPeso } from "./format";
import { EmptyState, ErrorState, LoadingRows, MicroLabel } from "./shared";

type PriceItemRow = {
  _id: string;
  itemId: string;
  variantName?: string;
  kind: "flat" | "time";
  amountCents?: number;
  setupFeeCents?: number;
  timeRateCents?: number;
  unitName?: string;
};

type PriceBookRow = {
  _id: string;
  name: string;
  currency: string;
  version: number;
  status: string;
  items: PriceItemRow[];
};

type QuoteArgs = {
  priceBookId: Id<"priceBooks">;
  selections: Array<{
    itemId: string;
    variant?: string;
    quantity?: number;
    durationMinutes?: number;
  }>;
};

function itemPriceLabel(item: PriceItemRow, currency: string): string {
  if (item.kind === "flat") return formatPeso(item.amountCents, currency);
  return `${formatPeso(item.setupFeeCents, currency)} + ${formatPeso(item.timeRateCents, currency)}/${item.unitName ?? "hour"}`;
}

function QuoteTester({ books }: { books: PriceBookRow[] }) {
  const [bookId, setBookId] = React.useState("");
  const [itemKey, setItemKey] = React.useState("");
  const [quantity, setQuantity] = React.useState("1");
  const [durationMinutes, setDurationMinutes] = React.useState("60");
  const [quoteArgs, setQuoteArgs] = React.useState<QuoteArgs | null>(null);

  // The tester only quotes active books; archived books stay listed (with
  // their pill) above but cannot be picked here.
  const activeBooks = books.filter((book) => book.status === "active");
  const selectedBook =
    activeBooks.find((book) => book._id === bookId) ?? activeBooks[0];
  const selectedItem =
    selectedBook?.items.find(
      (item) => `${item.itemId}|${item.variantName ?? ""}` === itemKey,
    ) ?? selectedBook?.items[0];

  const quoteQuery = useQuery(
    quoteArgs
      ? convexQuery(api.catalog.priceBooks.quote, quoteArgs)
      : convexQuery(api.catalog.priceBooks.quote, "skip"),
  );

  function handleBookChange(value: string) {
    setBookId(value);
    setItemKey("");
    setQuoteArgs(null);
  }

  function handleQuote() {
    if (!selectedBook || !selectedItem) return;
    const qty = Number.parseInt(quantity, 10);
    const duration = Number.parseInt(durationMinutes, 10);
    setQuoteArgs({
      priceBookId: selectedBook._id as Id<"priceBooks">,
      selections: [
        {
          itemId: selectedItem.itemId,
          variant: selectedItem.variantName,
          quantity: Number.isSafeInteger(qty) && qty >= 1 ? qty : 1,
          durationMinutes:
            selectedItem.kind === "time"
              ? Number.isSafeInteger(duration) && duration >= 0
                ? duration
                : 0
              : undefined,
        },
      ],
    });
  }

  if (activeBooks.length === 0) return null;

  const quote = quoteQuery.data;

  return (
    <Card>
      <CardHeader className="pb-2">
        <h2 className="text-base font-semibold tracking-tight">Quote tester</h2>
      </CardHeader>
      <CardContent className="grid gap-4">
        <FieldGroup>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="quote-book">Price book</FieldLabel>
              <Select
                value={selectedBook?._id ?? ""}
                onValueChange={handleBookChange}
              >
                <SelectTrigger id="quote-book" className="w-full">
                  <SelectValue placeholder="Pick a price book" />
                </SelectTrigger>
                <SelectContent>
                  {activeBooks.map((book) => (
                    <SelectItem key={book._id} value={book._id}>
                      {book.name} (v{book.version})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel htmlFor="quote-item">Item</FieldLabel>
              <Select
                value={
                  selectedItem
                    ? `${selectedItem.itemId}|${selectedItem.variantName ?? ""}`
                    : ""
                }
                onValueChange={(value) => {
                  setItemKey(value);
                  setQuoteArgs(null);
                }}
              >
                <SelectTrigger id="quote-item" className="w-full">
                  <SelectValue placeholder="Pick an item" />
                </SelectTrigger>
                <SelectContent>
                  {(selectedBook?.items ?? []).map((item) => (
                    <SelectItem
                      key={item._id}
                      value={`${item.itemId}|${item.variantName ?? ""}`}
                    >
                      {item.itemId}
                      {item.variantName ? ` — ${item.variantName}` : ""} (
                      {item.kind})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field>
              <FieldLabel htmlFor="quote-quantity">Quantity</FieldLabel>
              <Input
                id="quote-quantity"
                inputMode="numeric"
                value={quantity}
                onChange={(event) => {
                  setQuantity(event.target.value);
                  setQuoteArgs(null);
                }}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="quote-duration">
                Duration (minutes)
              </FieldLabel>
              <Input
                id="quote-duration"
                inputMode="numeric"
                value={durationMinutes}
                disabled={selectedItem?.kind !== "time"}
                onChange={(event) => {
                  setDurationMinutes(event.target.value);
                  setQuoteArgs(null);
                }}
              />
            </Field>
          </div>
        </FieldGroup>
        <Button
          className="w-full sm:w-fit"
          onClick={handleQuote}
          disabled={!selectedBook || !selectedItem}
        >
          Get quote
        </Button>

        {quoteQuery.isPending && quoteArgs ? (
          <p className="font-mono text-xs text-muted-foreground">Quoting…</p>
        ) : quoteQuery.error ? (
          <p className="text-sm text-muted-foreground">
            {errorMessage(quoteQuery.error)}
          </p>
        ) : quote ? (
          <div className="grid gap-2 rounded-xl border border-border px-3 py-3">
            <MicroLabel>Quote result</MicroLabel>
            <ul className="grid gap-1">
              {quote.lines.map((line) => (
                <li
                  key={`${line.itemId}-${line.variant ?? "base"}-${line.quantity}-${line.lineTotalCents}`}
                  className="flex items-baseline justify-between gap-3 text-sm"
                >
                  <span>
                    {line.itemId}
                    {line.variant ? ` — ${line.variant}` : ""} × {line.quantity}
                  </span>
                  <span className="font-mono text-xs">
                    {formatCents(line.lineTotalCents, quote.currency)}
                  </span>
                </li>
              ))}
            </ul>
            <div className="flex items-baseline justify-between border-t border-border pt-2 text-sm">
              <span className="text-muted-foreground">Subtotal</span>
              <span className="font-mono text-xs">
                {formatCents(quote.subtotalCents, quote.currency)}
              </span>
            </div>
            <div className="flex items-baseline justify-between">
              <span className="font-medium">Total</span>
              <span className="font-mono text-sm font-medium">
                {formatCents(quote.totalCents, quote.currency)}
              </span>
            </div>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            Pick a book and item, then run a quote to preview pricing.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

export function PriceBooksSection() {
  const query = useQuery(
    convexQuery(api.catalog.priceBooks.listPriceBooks, {}),
  );
  const books = React.useMemo<PriceBookRow[]>(
    () => (query.data ?? []) as PriceBookRow[],
    [query.data],
  );

  if (query.isPending) return <LoadingRows rows={4} />;
  if (query.error) {
    return (
      <ErrorState
        message={errorMessage(query.error)}
        onRetry={() => void query.refetch()}
      />
    );
  }
  if (books.length === 0) {
    return (
      <EmptyState
        title="No price books yet"
        description="Price books are created when you add a new service."
      />
    );
  }

  return (
    <div className="grid gap-4">
      <Card>
        <CardHeader className="pb-2">
          <h2 className="text-base font-semibold tracking-tight">
            Price books
          </h2>
        </CardHeader>
        <CardContent className="p-0">
          <ul className="divide-y divide-border">
            {books.map((book) => (
              <li key={book._id} className="grid gap-2 px-4 py-3.5 sm:px-5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{book.name}</span>
                  {book.status === "active" ? (
                    <Badge
                      variant="outline"
                      className="border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300"
                    >
                      Active
                    </Badge>
                  ) : (
                    <Badge variant="secondary">Archived</Badge>
                  )}
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {book.currency} · v{book.version} · {book.items.length} item
                    {book.items.length === 1 ? "" : "s"}
                  </span>
                </div>
                {book.items.length > 0 ? (
                  <ul className="grid gap-1">
                    {book.items.map((item) => (
                      <li
                        key={item._id}
                        className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground"
                      >
                        <span className="font-mono break-all text-foreground">
                          {item.itemId}
                        </span>
                        {item.variantName ? (
                          <span>{item.variantName}</span>
                        ) : null}
                        <Badge variant="outline">{item.kind}</Badge>
                        <span>{itemPriceLabel(item, book.currency)}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    No price items yet.
                  </p>
                )}
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>
      <QuoteTester books={books} />
    </div>
  );
}
