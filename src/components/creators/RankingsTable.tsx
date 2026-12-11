import Link from "next/link";
import { Avatar } from "@/components/ui/Basics";
import type { RankingItem } from "@/lib/creators/types";
import { compact, dateUTC } from "@/lib/format";
import { GRADE_WORDS } from "./labels";

/**
 * The public rankings as a table: position, creator, grade, score, followers, when last graded.
 * Positions follow the order given (best score first). Names come from X and are plain text.
 */
export function RankingsTable({ items }: { items: RankingItem[] }) {
  return (
    <div className="overflow-x-auto rounded-lg border border-line bg-surface">
      <table className="w-full min-w-[36rem] text-left text-[0.9375rem]">
        <caption className="sr-only">Creators in the rankings, best score first</caption>
        <thead className="bg-sunken text-small text-muted">
          <tr>
            <th scope="col" className="w-14 px-4 py-2.5 text-right font-medium">
              #
            </th>
            <th scope="col" className="px-4 py-2.5 font-medium">
              Creator
            </th>
            <th scope="col" className="px-4 py-2.5 font-medium">
              Grade
            </th>
            <th scope="col" className="px-4 py-2.5 text-right font-medium">
              Score
            </th>
            <th scope="col" className="hidden px-4 py-2.5 text-right font-medium sm:table-cell">
              Followers
            </th>
            <th scope="col" className="hidden px-4 py-2.5 text-right font-medium md:table-cell">
              Graded
            </th>
          </tr>
        </thead>
        <tbody className="nums divide-y divide-line">
          {items.map((item, i) => (
            <tr key={item.handle}>
              <td className="px-4 py-3 text-right font-semibold text-muted">{i + 1}</td>
              <th scope="row" className="px-4 py-3 font-normal">
                <Link href={`/creators/${encodeURIComponent(item.handle.toLowerCase())}`} className="group flex min-w-0 items-center gap-3">
                  <Avatar name={item.displayName ?? item.handle} size="sm" />
                  <span className="min-w-0">
                    <span className="block truncate font-medium text-fg group-hover:text-accent">{item.displayName ?? `@${item.handle}`}</span>
                    {item.displayName ? <span className="block truncate text-small text-muted">@{item.handle}</span> : null}
                  </span>
                </Link>
              </th>
              <td className="px-4 py-3">
                <span className="font-semibold text-fg">{item.grade}</span>
                <span className="ml-2 hidden text-small text-muted lg:inline">{GRADE_WORDS[item.grade]}</span>
              </td>
              <td className="px-4 py-3 text-right font-semibold text-fg">{Math.round(item.score)}</td>
              <td className="hidden px-4 py-3 text-right text-muted sm:table-cell">{compact(item.followers)}</td>
              <td className="hidden px-4 py-3 text-right text-muted md:table-cell">{dateUTC(item.updatedAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
