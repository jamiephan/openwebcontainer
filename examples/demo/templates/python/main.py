"""A small report on the reading list in books.csv.

    python main.py                 every book
    python main.py --since 1990    only newer ones
"""

import argparse
import csv
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path
from statistics import mean


@dataclass(frozen=True)
class Book:
    title: str
    author: str
    year: int
    pages: int
    rating: float

    @property
    def decade(self) -> str:
        return f"{self.year // 10 * 10}s"


def load(path: Path) -> list[Book]:
    with path.open(newline="") as f:
        return [
            Book(row["title"], row["author"], int(row["year"]), int(row["pages"]), float(row["rating"]))
            for row in csv.DictReader(f)
        ]


def report(books: list[Book]) -> None:
    print(f"{'Title':<28}{'Author':<20}{'Year':>5}{'Pages':>7}  Rating")
    for book in sorted(books, key=lambda b: b.rating, reverse=True):
        print(f"{book.title:<28}{book.author:<20}{book.year:>5}{book.pages:>7}  {'★' * round(book.rating)} {book.rating}")

    decades = defaultdict(int)
    for book in books:
        decades[book.decade] += book.pages
    print("\nPages per decade")
    for decade, pages in sorted(decades.items()):
        print(f"  {decade} {'█' * (pages // 25)} {pages}")

    print(f"\n{len(books)} books, {mean(b.rating for b in books):.2f} stars on average")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Report on a reading list.")
    parser.add_argument("file", nargs="?", type=Path, default=Path(__file__).with_name("books.csv"))
    parser.add_argument("--since", type=int, default=0, metavar="YEAR", help="leave out older books")
    args = parser.parse_args()
    report([book for book in load(args.file) if book.year >= args.since])
