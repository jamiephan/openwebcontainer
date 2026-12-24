<?php

namespace App\Tests;

use App\Cart;
use InvalidArgumentException;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

class CartTest extends TestCase
{
    private Cart $cart;

    protected function setUp(): void
    {
        $this->cart = new Cart();
        $this->cart->add('coffee', 450, 2);
        $this->cart->add('bagel', 300);
    }

    public function testItAddsUpItems(): void
    {
        $this->assertCount(3, $this->cart);
        $this->assertSame(1200, $this->cart->total());
    }

    public function testRemovingAnItemLowersTheTotal(): void
    {
        $this->cart->remove('coffee');

        $this->assertSame(300, $this->cart->total());
    }

    #[DataProvider('discounts')]
    public function testDiscounts(int $percent, int $expected): void
    {
        $this->assertSame($expected, $this->cart->total($percent));
    }

    public static function discounts(): array
    {
        return [
            'no discount' => [0, 1200],
            'ten percent' => [10, 1080],
            'everything' => [100, 0],
        ];
    }

    public function testTheQuantityMustBePositive(): void
    {
        $this->expectException(InvalidArgumentException::class);

        $this->cart->add('tea', 250, 0);
    }
}
