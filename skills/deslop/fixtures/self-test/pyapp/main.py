import os
from pyapp.helpers.text import greet
from pyapp.helpers.dates import fmt
from pyapp.clone_one import alpha
from pyapp.clone_two import beta
from pyapp.big import big


def main():
    leftover = 3
    print(greet(fmt(1)), alpha([1]), beta([2]), big(3))


if __name__ == "__main__":
    main()
