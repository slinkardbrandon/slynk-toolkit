def alpha(values):
    total = 0
    for value in values:
        if value > 10:
            total += value * 2
        elif value < 0:
            total -= abs(value)
        elif value == 5:
            total += value + 100
        else:
            total += value
    scaled = [item * 3 for item in values if item % 2 == 0]
    return total + sum(scaled)
